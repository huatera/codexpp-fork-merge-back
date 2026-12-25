import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createWriteStream} from 'node:fs';
import {mkdir,readFile,writeFile,stat,unlink,readdir,utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {createZstdCompress} from 'node:zlib';
import backend,{beforeLaunch} from '../backend/main.mjs';
import {fileHash} from '../backend/files.mjs';
import {queued} from '../backend/queue.mjs';
import {sandbox} from './sandbox.mjs';

const large=process.argv.includes('large');
const root=sandbox('chain');
const dataDir=join(root,'fork-merge-back'),sessions=join(root,'sessions'),locks=join(root,'thread-writer-locks');
for(const dir of [dataDir,sessions,locks])await mkdir(dir);
await writeFile(join(locks,'.coordination.lock'),'');
const db=new DatabaseSync(join(root,'state_5.sqlite'));
db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,archived INTEGER)');
const history=new DatabaseSync(join(root,'thread_history_1.sqlite'));
history.exec(`CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,rollout_ordinal INTEGER,rollout_end_ordinal INTEGER,
  status TEXT,rollout_byte_offset INTEGER,rollout_end_byte_offset INTEGER);
  CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
const insert=history.prepare(`INSERT INTO thread_turns VALUES(?,?,?,?,?,?,?)`);
const [target,...revisions]=Array.from({length:6},randomUUID.bind(null,{}));
const source=randomUUID(),ids=[target,...revisions,source];
const paths=ids.map((id,i)=>join(sessions,'rollout-sample-'+(id===source||!i?id:target+'_'+id)+'.jsonl'+(i<2?'.zst':'')));
const leaf=paths[5],timestamp='2026-12-25T01:00:00Z';
const size=async path=>(await stat(path)).size;
const digest=async path=>fileHash(path,await size(path));
const mb=1024*1024;
let base;
for(const [i,id] of ids.entries()){
  const isSource=i===6,isLeaf=i===5;
  const meta={history_mode:'paginated',id:isSource?source:target,...(!i||isSource?{}:{history_base:base})};
  let bytes=0,ordinal=isSource?0:base?.end_ordinal_exclusive??0;
  const row=(type,payload)=>{
    const line=JSON.stringify({timestamp,type,payload,ordinal:ordinal++})+'\n';
    bytes+=Buffer.byteLength(line);
    return line;
  };
  function* turn(status,content){
    const b=bytes,start=ordinal,turn_id=randomUUID();
    const event=(type,data)=>row('event_msg',{type,turn_id,...data});
    yield event('task_started');
    yield event('item_completed',{item:{type:'UserMessage',id:randomUUID(),content:[{type:'text',text:content}]}});
    const closed=status!=='inProgress';
    if(closed)yield event('task_complete',status==='failed'?{error:{message:'fixture'}}:{});
    insert.run(id,turn_id,start,closed?ordinal-1:null,status,b,closed?bytes:null);
  }
  function* chunks(){
    yield row('session_meta',meta);
    if(isSource){
      yield* turn('failed','codex://threads/'+target);
      yield* turn('failed','new message');
      return;
    }
    for(let n=0;n<[13,0,4,1,0,5][i];n++)yield* turn('inProgress','unfinished');
    if(i!==4)yield* turn('completed','有效历史 ' + i);
    const wanted=large?[635,0,230,26,0,96][i]*mb:0;
    while(bytes<wanted){
      const output=i===0?randomBytes(1500).toString('base64')+'a'.repeat(2100):'b'.repeat(4096);
      let chunk='';
      for(let n=0;n<(i===0?1:128);n++)chunk+=row('response_item',{type:'function_call_output',call_id:'call_'+ordinal,output});
      yield chunk;
    }
    yield row('event_msg',{type:'token_count'});
    if(!isLeaf){
      base={thread_id:id,end_byte_offset:bytes,end_ordinal_exclusive:ordinal};
      yield* turn('completed','discarded');
    }
  }
  const out=createWriteStream(paths[i],{flags:'wx'});
  if(i<2)await pipeline(chunks(),createZstdCompress(),out);
  else await pipeline(chunks(),out);
  history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(id,bytes,ordinal);
  if(isSource||isLeaf)db.prepare('INSERT INTO threads VALUES(?,?,0)').run(meta.id,paths[i]);
}
const api=backend({dataDir,sessionQuery:{readTitle:async()=>''},sessions:{append(){throw Error('unexpected append');}}});
const preview=()=>api.preview({source});
const before=()=>beforeLaunch({codexHome:root,stateDir:dataDir});
const request=p=>({source,target,key:p.native.key,acceptBackup:true});
const hashes=async()=>Promise.all(paths.map(digest));
const original=await hashes();
console.log('physical bytes',await Promise.all(paths.map(size)));
let start=performance.now(),p=await preview();
assert(p.native,p.nativeError);
assert.deepEqual([p.native.targetSegments,p.native.superseded,p.native.turns,p.native.failed],[6,23,2,2]);
console.log('preview',Math.round(performance.now()-start));
const offset=await size(leaf);
const cursor=history.prepare('SELECT next_rollout_ordinal n FROM thread_history_projection_state WHERE thread_id=?').get(ids[5]).n;
if(!large){
  const change=async(index,patch,pattern)=>{
    const path=paths[index],original=await readFile(path,'utf8');
    const rows=original.trimEnd().split('\n').map(JSON.parse);
    patch(rows);
    await writeFile(path,rows.map(r=>JSON.stringify(r)+'\n').join(''));
    try{
      const error=await preview().then(p=>p.nativeError,e=>e.message);
      assert.match(error,pattern);
    }finally{await writeFile(path,original);}
  };
  await change(2,rows=>rows[0].payload.history_base.end_byte_offset++,/字节|片段/);
  await change(3,rows=>rows[0].payload.history_base.end_byte_offset--,/字节|片段/);
  await change(5,rows=>rows[0].payload.forked_from_id=randomUUID(),/继承/);
  await change(5,rows=>rows[0].payload.history_base.thread_id=source,/归属/);
  await change(4,rows=>rows[0].payload.history_base.thread_id=ids[4],/异常/);
  const update=history.prepare("UPDATE thread_turns SET rollout_byte_offset=rollout_byte_offset+? WHERE thread_id=? AND status='inProgress'");
  update.run(1,target);
  assert.match((await preview()).nativeError,/边界/);
  update.run(-1,target);
  const fail=async(mutate,restore,pattern)=>{
    const job=await api.scheduleNative(request(await preview()));
    await mutate();
    assert.equal(await before(),false);
    const error=(await api.branches({source})).job.error;
    assert.match(error,pattern);
    assert.equal(await digest(leaf),original[5]);
    await restore();
    await api.cancelNative(job);
  };
  await fail(()=>update.run(1,target),()=>update.run(-1,target),/索引有变化/);
  const redirect=path=>db.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(path,target);
  await fail(()=>redirect(paths[3]),()=>redirect(leaf),/历史版本|变化/);
  const older=paths[2],old=await readFile(older,'utf8'),fixed=new Date(1750000000000);
  await utimes(older,fixed,fixed);
  await fail(async()=>{
    await writeFile(older,old.replace('discarded','discardeX'));
    await utimes(older,fixed,fixed);
  },()=>writeFile(older,old),/变化/);
  assert.deepEqual(await hashes(),original);
  p=await preview();
  console.log('PASS: invalid cuts, inherited targets, cycles, stale index, changed active path and same-size ancestor change');
}
start=performance.now();
const job=await api.scheduleNative(request(p));
console.log('schedule',Math.round(performance.now()-start));
assert(queued(dataDir)[0].checkpoint);
start=performance.now();
const success=await before(),ms=Math.round(performance.now()-start);
assert(success,JSON.stringify((await api.branches({source})).job));
const [record]=await api.index();
assert.equal(record.key,job.key);
const detail=await api.view(record);
assert.equal(await digest(detail.backup),original[5]);
assert.equal((await readdir(join(dataDir,'native-backups'))).length,1);
const result=await readFile(leaf);
assert(result.subarray(0,offset).equals(await readFile(detail.backup)));
const rows=result.subarray(offset).toString().trimEnd().split('\n').map(JSON.parse);
assert(rows.every((r,i)=>r.ordinal===cursor+i));
assert.equal((await preview()).messages.length,0);
const now=await hashes();
now[5]=original[5];
assert.deepEqual(now,original);
console.log('PASS: six files, compressed prefixes, 23 superseded, empty middle, exact backup, no replay. Offline ms:',ms);
db.close();history.close();
if(large)for(const path of [...paths,detail.backup])await unlink(path);
assert(ms<30000);
