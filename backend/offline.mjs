import {execFile} from 'node:child_process';
import {join,dirname,resolve,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {lstat,readFile,realpath,writeFile,rename,unlink,mkdir,link,statfs} from 'node:fs/promises';
import {nativeReceipt,sha} from './native.mjs';
import {checkReplacement,fileHash,stageFile,verifyCopies} from './files.mjs';
import {queued,enqueue,claim,finish,defer} from './queue.mjs';

const validId=id=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const validKey=key=>/^[a-f0-9]{64}$/.test(key);
const check=(yes,message)=>{if(!yes)throw Error(message);};
const exists=async path=>{try{await lstat(path);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const remove=async path=>{try{await unlink(path);}catch(e){if(e.code!=='ENOENT')throw e;}};
const load=async path=>JSON.parse(await readFile(path,'utf8'));
const fresh=(path,bytes)=>writeFile(path,bytes,{mode:0o600,flag:'wx',flush:true});
const homeKey=async home=>sha((await realpath(home)).toLowerCase());
const ttl=24*60*60*1000;

export async function schedule(dir,home,record,confirmedTurn){
  const job={key:record.key,source:record.source,target:record.target,confirmedTurn:confirmedTurn||null,
    time:Date.now(),home:await homeKey(home),version:1,restore:!!record.native?.context,
    before:record.before,checkpoint:record.checkpoint,bytes:record.offset};
  if(record.confirmedTarget)job.confirmedTarget=record.confirmedTarget;
  return enqueue(dir,job);
}

// FileShare.None prevents a second writer from acquiring Codex's coordination
// lock during the final swap. The script is constant; no paths are evaluated.
const swapScript=String.raw`
$ErrorActionPreference='Stop'
$plan=ConvertFrom-Json -InputObject $env:FMB_SWAP
$held=New-Object System.Collections.ArrayList
function Hold([string] $file,[IO.FileShare] $share) {
  $stream=[IO.File]::Open($file,[IO.FileMode]::Open,[IO.FileAccess]::Read,$share)
  [void]$held.Add($stream)
  return $stream
}
function Verify($stream,$expected) {
  $alg=[Security.Cryptography.SHA256CryptoServiceProvider]::new()
  try {
    $buf=[byte[]]::new(1048576)
    while(($n=$stream.Read($buf,0,$buf.Length)) -gt 0){
      $null=$alg.TransformBlock($buf,0,$n,$null,0)
    }
    $null=$alg.TransformFinalBlock($buf,0,0)
    $digest=[BitConverter]::ToString($alg.Hash).Replace('-','')
    if($digest -ne $expected){throw 'STALE'}
  } finally { $alg.Dispose() }
}
try {
  $null=Hold $plan.coordinator ([IO.FileShare]::None)
  foreach($lock in $plan.locks){
    if([IO.File]::Exists($lock)){$null=Hold $lock ([IO.FileShare]::None)}
  }
  foreach($s in $plan.sources){
    Verify (Hold $s.path ([IO.FileShare]::Read)) $s.digest
  }
  $sharing=[IO.FileShare]::Read -bor [IO.FileShare]::Delete
  $null=Hold $plan.target $sharing
  $null=Hold $plan.backup ([IO.FileShare]::Read)
  $candidate=Hold $plan.staged $sharing
  [Console]::Out.Write('L')
  [Console]::Out.Flush()
  if([Console]::ReadLine() -ne 'REPLACE'){throw 'CANCELLED'}
  $candidate.Dispose()
  [IO.File]::Replace($plan.staged,$plan.target,[System.Management.Automation.Language.NullString]::Value)
} finally {
  foreach($h in $held){$h.Dispose()}
}`;

// EOF, a crash or a timeout must release the locks without committing.
async function lockedSwap(swap,size,suffix,recheck){
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  let child,verification,problem;
  const done=new Promise((resolve,reject)=>{
    child=execFile(shell,['-NoProfile','-NonInteractive','-Command',swapScript],{
      windowsHide:true,timeout:size>128*1024*1024||swap.sources.length>1?30000:12000,env:{...process.env,FMB_SWAP:JSON.stringify(swap)}
    },(e,_,stderr)=>{
      if(!e)return resolve();
      if(e.killed)return reject(Error('离线校验超时，请在磁盘空闲时重新预览。'));
      if(stderr.includes('STALE'))return reject(Error('写入前历史数据已改变。'));
      reject(Error('会话仍被占用或无法独占替换，请完全退出 Codex 和相关 CLI 后重试。'));
    });
  });
  child.stdin.on('error',()=>{}); // Early lock failure can close the pipe.
  child.stdout.once('data',data=>{
    if(String(data)!=='L'){child.stdin.end();return;}
    verification=verifyCopies(swap,size,suffix).then(async after=>{
      // The archived prefixes can be large. Re-read the active path and
      // projection after their digests are verified, still under the lock.
      await recheck();
      child.stdin.end('REPLACE\n');
      return after;
    }).catch(e=>{problem=e;child.stdin.end();});
  });
  try{await done;}catch(e){await verification;throw problem||e;}
  const after=await verification;
  check(validKey(after?.digest),'离线校验未完成。');
  return after;
}

async function replaceOffline(home,dir,plan,budget){
  const {src,dst,record,suffix,sourceHashes}=plan;
  check((await lstat(dst.path)).nlink===1,'主对话文件有其他硬链接，未写入。');
  const backups=join(dir,'native-backups');
  await mkdir(backups,{recursive:true,mode:0o700});
  check(!(await lstat(backups)).isSymbolicLink(),'备份目录不能是符号链接。');
  const backup=join(backups,record.key+'.bak');
  const free=async path=>{
    const {bsize,bavail}=await statfs(path);
    check(bsize*bavail>dst.size+suffix.length+64*1024*1024,'备份或临时文件所在磁盘空间不足。');
  };
  if(!await exists(backup)){
    await free(backups);
    const tmp=join(backups,randomUUID()+'.tmp');
    try{
      await stageFile(tmp,dst);
      await link(tmp,backup);
    }finally{await remove(tmp);}
  }
  const saved=await lstat(backup);
  check(saved.isFile()&&saved.nlink===1&&saved.size===dst.size,'备份校验失败。');
  budget();
  await free(dirname(dst.path));
  const stage=join(dirname(dst.path),`.native-${randomUUID()}.tmp`);
  const lockDir=join(home,'thread-writer-locks');
  const swap={coordinator:join(lockDir,'.coordination.lock'),locks:[src.id,dst.id].map(id=>join(lockDir,id+'.lock')),
    sources:sourceHashes,target:dst.path,staged:stage,backup,before:record.before};
  check((await lstat(swap.coordinator)).isFile(),'无法核对本机写入锁。');
  try{
    await stageFile(stage,dst,suffix);
    budget();
    const after=await lockedSwap(swap,dst.size,suffix,async()=>{
      await plan.recheck();
      budget();
    });
    check(await checkReplacement(dst.path,dst.size+suffix.length,after),'替换后校验失败。');
  }finally{await remove(stage);}
}

// A power loss can leave the running marker on either side of Replace().
// Reconcile receipts only. Never repeat a replacement or roll back a user edit.
async function reconcile(home,dir,locate,job){
  check(validKey(job.key)&&validId(job.target)&&job.home===await homeKey(home),'无法核实上次任务。');
  const pending=join(dir,`pending-${job.target}.json`),saved=join(dir,`merge-${job.key}.json`);
  let error='上次原生合并中断，未自动重试。请核对主对话和备份。';
  const path=await exists(saved)?saved:pending;
  if(await exists(path)){
    const r=await load(path);
    if(r.key===job.key&&r.target===job.target&&r.source===job.source&&r.native){
      const file=await locate(home,r.target).catch(()=>null);
      if(file&&!file.compressed&&file.rolloutId===r.rolloutId){
        if(await nativeReceipt(file,r)){
          if(path===pending)await rename(pending,saved);
          return;
        }
        if(path===pending&&(await lstat(file.path)).size===r.offset&&await fileHash(file.path,r.offset)===r.before){
          await remove(pending);
          error='上次启动已中断。已核对主对话未改变，请重新预览。';
        }
      }
    }
  }
  return error;
}

const outOfTime=Symbol('before-launch budget');
async function applyOne(home,dir,prepare,job,budget){
  let plan,pending,owned=false;
  try{
    check(job.version===1&&validKey(job.key)&&validId(job.source)&&validId(job.target)&&job.source!==job.target,
      '任务格式无效。');
    check(job.home===await homeKey(home),'Codex 数据目录与预览时不一致。');
    check(Number.isSafeInteger(job.time)&&Date.now()>=job.time&&Date.now()-job.time<ttl,'合并请求已超过 24 小时，请重新预览。');
    check(job.checkpoint===undefined||validKey(job.checkpoint)&&validKey(job.before),'离线核对信息不完整。');
    plan=await prepare(job,validKey(job.before)?job.before:undefined,job.checkpoint);
    const {record,dst}=plan;
    check(record.key===job.key&&record.target===job.target&&record.source===job.source,'会话版本已改变，请重新预览。');
    budget();
    pending=join(dir,`pending-${dst.id}.json`);
    record.time=Date.now();
    await fresh(pending,JSON.stringify(record));
    owned=true;
    await replaceOffline(home,dir,plan,budget);
    check(await nativeReceipt(dst,record),'原生合并回读失败。');
    await rename(pending,join(dir,`merge-${record.key}.json`));
  }catch(e){
    // This sentinel can only be raised before sending REPLACE. Never retry
    // a task for which the child may already have received that command.
    if(e===outOfTime){
      if(owned)await remove(pending);
      return outOfTime;
    }
    let unchanged=!owned;
    if(owned){
      unchanged=await fileHash(plan.dst.path,plan.dst.size).then(hash=>hash===plan.record.before,()=>false);
      if(unchanged)await remove(pending);
    }
    return unchanged?'未合并：'+String(e.message).slice(0,180):
      '写入状态待核对。已禁止重复写入，请核对主对话和 native-backups 中的备份。';
  }
}

// Only the before-launch entry point can apply a snapshot of the queue.
// Leave headroom for the receipt and launcher teardown within the 30s hook.
export async function applyScheduled(home,dir,prepare,locate,deadline=performance.now()+26000){
  const snapshot=queued(dir).filter(j=>j.state!=='failed');
  if(!snapshot.length)return;
  const budget=()=>{if(performance.now()>=deadline)throw outOfTime;};
  let ok=true;
  for(const [index,next] of snapshot.entries()){
    const rest=()=>snapshot.slice(index).map(j=>j.id);
    const reserve=next.bytes>128*1024*1024?16000:1800;
    if(deadline-performance.now()<(index?reserve:0)){
      defer(dir,rest());
      return false;
    }
    const job=claim(dir,next.id);
    if(!job)continue;
    let error;
    try{
      error=job.state==='running'?await reconcile(home,dir,locate,job):
        await applyOne(home,dir,prepare,job,budget);
    }catch{
      error='任务状态待核对。请检查主对话、合回记录和备份，不要重复提交。';
    }
    if(error===outOfTime){
      defer(dir,rest(),job);
      return false;
    }
    finish(dir,job,error);
    if(error)ok=false;
  }
  return ok;
}

export function launchDirectory(ctx){
  // The backend's data lives next to user_scripts, even on installations
  // where the launcher's state and configuration roots differ.
  const pkg=dirname(dirname(fileURLToPath(import.meta.url)));
  const scripts=dirname(pkg);
  if(basename(scripts)==='user_scripts'&&basename(pkg)==='fork-merge-back')
    return join(dirname(scripts),'extension-data',basename(pkg));
  const state=resolve(ctx.stateDir);
  return basename(state)==='fork-merge-back'?state:join(state,'extension-data','fork-merge-back');
}
