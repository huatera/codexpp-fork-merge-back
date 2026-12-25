import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile, readdir, realpath, rename, stat, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, join, relative, sep, isAbsolute} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as wait} from 'node:timers/promises';
import * as zlib from 'node:zlib';
import {attach, bundle, directUser, imageBlocks, richTool, signature, show, toolTypes} from './items.mjs';
import {capture,inferInterruptions,maxNativeBytes,nativeBatch,nativeReceipt,projected,verifyTimeline} from './native.mjs';
import {applyScheduled,launchDirectory,schedule} from './offline.mjs';
import {cancel,conflict,queued,summary} from './queue.mjs';
import {fileHash} from './files.mjs';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const rolloutName = /^rollout-(?:[^_\\/]+-)?([a-f\d-]{36})(?:_([a-f\d-]{36}))?\.jsonl(?:\.zst)?$/i;
const roots=['sessions','archived_sessions'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (ok, reason) => { if (!ok) throw Error(reason); };
const sig = s => `${s.size}:${s.mtimeMs}`;
const appendLimit=3_500_000;
const appendError=bytes=>bytes>=appendLimit?
  `本次内容共 ${(bytes/1e6).toFixed(2)} MB，单次上下文追加须小于 ${appendLimit/1e6} MB。`:null;
const unchanged = '会话有变化，未合回。请重新预览。';
const uncertain = '上次追加尚未核实，已暂停重复写入。请稍后重新预览并核对主对话。';
const normal = path => process.platform === 'win32' ? path.replace(/^\\\\\?\\([a-z]:\\)/i,'$1') : path;

async function lookup(home, id) {
  check(uuid.test(id), '请输入本地会话的链接或 ID。');
  const [row]=await catalog(home,id);
  check(row, `本机索引中找不到会话 ${id}。无法确定当前版本，请在 Codex 打开该会话后重新预览。`);
  return row;
}

// The picker searches titles and IDs only. Opening histories is deferred
// until the user selects a pair, including for threads beyond the first 200.
async function catalog(home,source){
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true});
  try{
    const cols=new Set(db.prepare('PRAGMA table_info(threads)').all().map(c=>c.name));
    const title=cols.has('title')?'title':"''";
    const name=cols.has('name')?`COALESCE(NULLIF(name,''),${title})`:title;
    const updated=cols.has('updated_at')?'updated_at':'0';
    const scope=cols.has('thread_source')?'thread_source':'NULL';
    const select=`SELECT id,rollout_path,archived,${name} AS label,${updated} AS t,${scope} AS scope FROM threads`;
    if(!source)return db.prepare(`${select} WHERE ${scope} IS NULL OR ${scope}='user' ORDER BY t DESC,id`).all();
    const rows=db.prepare(`${select} WHERE id=?`).all(source);
    check(rows[0]?.scope==null||rows[0].scope==='user','只支持普通用户会话，不能使用子代理或系统会话。');
    return rows;
  }finally{db.close();}
}

// The first UUID owns the thread. The optional second UUID identifies a
// particular physical rollout, which can change after a history edit.
async function locate(home, id, row) {
  check(uuid.test(id), '会话 ID 无效。');
  row ??= await lookup(home,id);
  check(typeof row.rollout_path==='string' && isAbsolute(row.rollout_path),'本机会话索引缺少有效路径。');
  let path;
  try {
    path=normal(await realpath(row.rollout_path));
  } catch(e) {
    if(e.code!=='ENOENT')throw e;
    if(row.rollout_path.endsWith('.jsonl')) {
      try { path=normal(await realpath(row.rollout_path+'.zst')); }
      catch(err) { if(err.code!=='ENOENT')throw err; }
    }
    check(path,'本机找不到该会话文件，请先打开会话再试。');
  }
  const rel=relative(normal(await realpath(home)),path);
  check(!isAbsolute(rel) && roots.includes(rel.split(sep)[0]),'会话文件不在本机 Codex 会话目录中，已停止。');
  const match=rolloutName.exec(basename(path));
  check(match && match[1].toLowerCase()===id.toLowerCase() && (!match[2]||uuid.test(match[2])),
    '文件名与会话 ID 不匹配，已停止。');
  return {id,path,archived:!!row.archived||rel.split(sep)[0]==='archived_sessions',rolloutId:match[2]||id,compressed:path.endsWith('.zst')};
}

async function lines(path, start, end, visit, measure=false) {
  if (end <= start) return;
  const compressed=path.endsWith('.zst');
  check(!compressed || (start===0 && typeof zlib.createZstdDecompress==='function'),
    '当前环境无法读取压缩记录，请先在 Codex 中打开此会话。');
  const raw=createReadStream(path,{start,end:end-1,highWaterMark:end-start>128*1024*1024?512*1024:65536});
  const input=compressed?raw.pipe(zlib.createZstdDecompress({chunkSize:256*1024})):raw;
  if(compressed)raw.on('error',err=>input.destroy(err));
  input.setEncoding('utf8');
  const reader = createInterface({input,crlfDelay:Infinity});
  let offset=start,decoded=0;
  // readline strips delimiters, including the distinction between a final
  // newline and EOF. Check the actual decoded length on compressed sources.
  if(measure&&compressed)input.on('data',chunk=>{decoded+=Buffer.byteLength(chunk);});
  try {
    for await (const line of reader) {
      const begin=offset;
      if(measure)offset+=Buffer.byteLength(line)+1;
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); }
      catch { throw Error('会话记录不完整，已停止。请等会话空闲后重试。'); }
      if (visit(row,begin,offset) === false) break;
    }
  } finally {
    reader.close();
    if(compressed){raw.unpipe(input);input.destroy();}
    raw.destroy();
  }
  return decoded;
}

function checkMeta(file,type,meta) {
  check(type==='session_meta' && meta?.id===file.id, '会话身份与本地索引不一致。');
}
async function header(file) {
  let meta;
  await lines(file.path,0,(await stat(file.path)).size,({type,payload,ordinal})=>{
    checkMeta(file,type,payload);
    meta={...payload,firstOrdinal:ordinal??0};
    return false;
  });
  check(meta,'会话记录为空。');
  return meta;
}
function parentOf(meta) {
  const id=meta.forked_from_id;
  return uuid.test(id) && id!==meta.id && !meta.source?.subagent ? id : null;
}
function linkedIds(text) {
  const ids=new Set();
  for(const [,id] of String(text||'').matchAll(/codex:\/\/threads\/([a-f0-9-]{36})(?![a-f0-9-])/ig)){
    if(uuid.test(id))ids.add(id.toLowerCase());
  }
  return [...ids];
}
function connection(src,optional=false) {
  const fork=parentOf(src.meta);
  if(fork)return {kind:'fork',target:fork};
  check(!src.meta.history_base && !src.meta.forked_from_id && !src.meta.source?.subagent,
    '无法核实会话来源，未写入。');
  const ids=linkedIds(src.firstUser);
  if(optional&&(ids.length!==1||ids[0]===src.id))return {kind:'custom',target:null};
  check(ids.length,'请选择首条消息带有原对话链接的新会话，或选择 Fork 分支。');
  check(ids.length===1,'首条消息引用了多个对话，无法确定目标，未写入。');
  check(ids[0]!==src.id,'不能把会话合回自身。');
  return {kind:'link',target:ids[0]};
}
async function rolloutFiles(home) {
  const files=new Map();
  const owners=new Map();
  for(const root of roots) {
    const dir=join(home,root);
    let names;
    try { names=await readdir(dir,{recursive:true}); }
    catch(e) { if(e.code==='ENOENT')continue; throw e; }
    for(const name of names) {
      const m=rolloutName.exec(basename(name));
      if(!m)continue;
      const id=m[2]||m[1];
      const row={owner:m[1],rollout_path:join(dir,name),rolloutId:id};
      files.set(id,files.has(id)?null:row);
      if(!owners.has(m[1]))owners.set(m[1],[]);
      owners.get(m[1]).push(row);
    }
  }
  return {files,owners};
}

async function verifyBase(home,src,dst,files) {
  const base=src.meta.history_base;
  if(!base)return;
  check(uuid.test(base.thread_id),'无法核对分支的历史来源。');
  if(base.thread_id===dst.rolloutId)return;
  // A fork can reference an older file of the parent. Never substitute a
  // physical history_base.thread_id for the logical forked_from_id.
  const row=(await files()).files.get(base.thread_id);
  check(row?.owner===dst.id, row?.owner===src.id?
    '分支自身包含多段历史，无法确认全部新增消息，未写入。':
    '无法确认分支引用的历史文件属于原主对话，未写入。');
  const baseFile=await locate(home,dst.id,row);
  check(baseFile.rolloutId===base.thread_id,'分支的历史文件编号不一致，已停止。');
  await header(baseFile);
}

// A local edit can put earlier turns in prior rollouts of the SAME thread.
// Stop at a true fork boundary; never replay a referenced parent's messages.
async function segments(home,file,files) {
  const chain=[],seen=new Set();
  let cut=null;
  for(;;) {
    check(!seen.has(file.rolloutId) && chain.length<100,'会话历史链异常，已停止。');
    seen.add(file.rolloutId);
    const before=await stat(file.path);
    const meta=await header(file);
    chain.unshift({file,cut,before,meta});
    const base=meta.history_base;
    if(!base || file.rolloutId===file.id || base.thread_id===parentOf(meta))break;
    check(uuid.test(base.thread_id),'历史片段缺少来源编号。');
    const row=(await files()).files.get(base.thread_id);
    if(row?.owner!==file.id) {
      check(parentOf(meta) && row?.owner===parentOf(meta),'无法确认先前历史片段的归属，未写入。');
      break;
    }
    check(Number.isSafeInteger(base.end_ordinal_exclusive) && base.end_ordinal_exclusive>0 &&
      Number.isSafeInteger(base.end_byte_offset) && base.end_byte_offset>0,
      '旧记录缺少有效的截断位置，未写入。');
    file=await locate(home,file.id,row);
    check(file.rolloutId===base.thread_id,'旧记录的编号不一致，未写入。');
    cut=base;
  }
  return chain;
}

// The index designates the active leaf; sibling edits are not continuations.
// Only inspect their headers. A stale ancestor must never be used as a leaf.
async function revision(home,id,chain,inventory,source) {
  const used=new Set(chain.map(s=>s.file.rolloutId));
  const rows=inventory.owners.get(id)||[];
  const extras=[];
  for(const row of rows) {
    check(inventory.files.get(row.rolloutId)===row,'存在重复的历史文件，无法确定当前版本，未写入。');
    if(used.has(row.rolloutId))continue;
    const file=await locate(home,id,row);
    const meta=await header(file);
    const base=meta.history_base;
    check(base && uuid.test(base.thread_id) && base.thread_id!==chain.at(-1).file.rolloutId &&
      inventory.files.get(base.thread_id)?.owner===id && meta.firstOrdinal===base.end_ordinal_exclusive,
      '索引与本地历史版本不一致，无法确定当前末轮。请重新打开会话核对，未写入。');
    extras.push([file.path,base.thread_id,meta.firstOrdinal,sig(await stat(file.path))]);
  }
  check(rows.length===chain.length+extras.length,unchanged);
  check(source||!extras.length,'主对话存在多个历史版本，无法安全确定写入位置，未写入。');
  return {extras:extras.sort(([a],[b])=>a.localeCompare(b)),ordinals:chain.map(s=>s.meta.firstOrdinal)};
}

async function replay(chain,visit,measure=false) {
  let expected;
  for(const segment of chain) {
    const {file,cut,before,meta}=segment;
    let first=true,last,done=false;
    const end=cut&&!file.compressed?cut.end_byte_offset:before.size;
    check(end<=before.size,'会话历史片段不完整，未写入。');
    if(measure)segment.retained={bytes:0,next:meta.firstOrdinal,valid:true};
    const decoded=await lines(file.path,0,end,(row,begin,offset)=>{
      if(cut && row.ordinal>=cut.end_ordinal_exclusive) {
        check(file.compressed,'历史片段的结束位置不一致，未写入。');
        return false;
      }
      if(measure){
        const range=segment.retained;
        if(row.ordinal!==range.next++||range.bytes!==begin||!first&&row.type==='session_meta')range.valid=false;
        range.bytes=offset;
      }
      if(last!=null && row.ordinal!=null)check(row.ordinal===last+1,'历史片段序号不连续，未写入。');
      last=row.ordinal;
      if(first) {
        checkMeta(file,row.type,row.payload);
        check(expected==null || row.ordinal===expected,'相邻历史片段不连续，未写入。');
        first=false;
        return;
      }
      if(visit(row,segment,begin,offset)===false){done=true;return false;}
    },measure);
    if(done)return;
    if(measure&&file.compressed&&(cut?decoded<cut.end_byte_offset:decoded!==segment.retained.bytes))
      segment.retained.valid=false;
    check(!first && (!cut||last===cut.end_ordinal_exclusive-1),'历史片段缺失，未写入。');
    expected=cut?.end_ordinal_exclusive;
    check(sig(await stat(file.path))===sig(before),unchanged);
  }
}

function userContent({type,payload:p}) {
  if(type!=='event_msg')return;
  if(p?.type==='user_message')return {text:p.message||'',content:directUser(p)};
  if(p?.type==='item_completed'&&p.item?.type==='UserMessage')
    return {text:parts(p.item.content),content:p.item.content||[]};
}

async function discover(home,file,files,optional=false) {
  const chain=await segments(home,file,files);
  const meta=chain[0].meta;
  let firstUser;
  if(!parentOf(meta))await replay(chain,row=>{
    const user=userContent(row);
    if(user){firstUser=user.text;return false;}
  });
  const link=connection({...file,meta,firstUser},optional);
  return {...link,meta,chain};
}

const parts = blocks => (blocks || []).filter(p=>['text','Text','input_text','output_text'].includes(p.type))
  .map(p=>p.text).filter(v=>typeof v==='string').join('\n');
const pair = ({role,text}) => [role,text];
const phaseOf = phase => ['commentary','final_answer'].includes(phase) ? phase : null;

// Only skip the known, standalone side-chat template. Normalize the local
// parent ID; a changed template or any extra user text must remain visible.
function sideBoundary(meta,p){
  const parent=parentOf(meta);
  if(!parent||!meta.history_base||p.role!=='user'||p.content?.length!==1||
    p.content[0]?.type!=='input_text'||p.internal_chat_message_metadata_passthrough?.turn_id!=='auto-compact-1')return false;
  const text=p.content[0].text;
  if(typeof text!=='string'||!text.startsWith('Side conversation boundary.\n\n')||
    !text.includes(`\nParent chat: {"threadId":"${parent}","hostId":"local"}\n`))return false;
  return createHash('sha256').update(text.replace(parent,'<parent>')).digest('hex')===
    '78772ddb743b2a46d73837299c97a14789ec6aac3d14783d2b82a7e8e68a5608';
}

async function readThread(home,file,source,files,chain) {
  chain??=await segments(home,file,files);
  const meta=chain[0].meta,before=chain.at(-1).before;
  const state=await revision(home,file.id,chain,await files(),source);
  const measure=source||chain.length>1||file.compressed;
  let turn='',running=false,lastStatus='',pendingImage,lastUser,waiting,lastOrdinal,boundary;
  const turns = new Set(), messages=[], callIds=new Set(),frames=new Map();
  const add = (role,text,phase,blocks) => {
    if (typeof text!=='string')return;
    const m={role,text,phase:phaseOf(phase),turn};
    if(role==='user'){
      lastUser=text;
      if(blocks)attach(m,blocks,pendingImage?.texts.includes(text.trim())||!text.trim()?pendingImage?.images:[]);
      if(m.lost)waiting={m,blocks};
      pendingImage=null;
    }
    if(text.trim()||m.content||m.lost)messages.push(m);
  };
  await replay(chain,(row,segment,begin,offset)=>{
    lastOrdinal=row.ordinal;
    const {type,payload:p}=row;
    if (!p) return;
    const preceding=waiting;
    waiting=null;
    if (type==='event_msg' && p.type==='thread_rolled_back')
      throw Error('会话发生过历史回退，无法可靠确认边界，未写入。');
    if ((type==='turn_context'||(type==='event_msg' && p.type==='task_started')) && p.turn_id) {
      if (turn!==p.turn_id || p.type==='task_started'){
        running=true;
        lastUser=undefined;
        pendingImage=null;
      }
      turn=p.turn_id;
      turns.add(turn);
    }
    if (type==='event_msg' && ['task_complete','turn_aborted'].includes(p.type)) {
      if (!p.turn_id || p.turn_id===turn){running=false;lastStatus=p.type;}
    }
    if(type==='event_msg'&&['task_started','task_complete','turn_aborted'].includes(p.type)){
      const boundary={id:p.turn_id,ordinal:row.ordinal,byte:p.type==='task_started'?begin:offset,status:p.type==='task_started'?'start':
        p.type==='turn_aborted'?'interrupted':p.error?'failed':'completed'};
      (segment.boundaries??=[]).push(boundary);
    }
    if (!source) {
      if(type==='response_item'&&p.call_id)callIds.add(p.call_id);
      return;
    }
    capture(frames,turn,row);
    // Use visible events, not user-role environment blocks or model reasoning.
    if (type==='event_msg') {
      const user=userContent(row);
      if(user)add('user',user.text,null,user.content);
      else if(p.type==='item_completed' && p.item?.type==='AgentMessage')add('assistant',parts(p.item.content),p.item.phase);
      else if(p.type==='agent_message')add('assistant',p.message,p.phase);
    }
    if (type==='response_item') {
      if(toolTypes.has(p.type)){
        const m={tool:p.type,item:richTool(p),turn,index:messages.length};
        // Native metadata is not part of the v1.2 receipt fingerprint.
        Object.defineProperties(m,{originalId:{value:p.id},ordinal:{value:row.ordinal},
          originalNamespace:{value:p.namespace}});
        messages.push(m);
      }
      if(running&&p.type==='message'&&p.role==='user') {
        const images=imageBlocks(p.content);
        const texts=(p.content||[]).filter(c=>typeof c.text==='string').map(c=>c.text.trim());
        pendingImage=images.length?{texts,images}:null;
        // Some legacy rollouts put the visible event before the image payload.
        if(preceding&&images.length&&(!preceding.m.text.trim()||texts.includes(preceding.m.text.trim()))){
          attach(preceding.m,preceding.blocks,images);
          pendingImage=null;
        }
      }
      // An earlier merge into this branch has no native turn of its own.
      if (!running && p.type==='message' && ['user','assistant'].includes(p.role) &&
        /^auto-compact-\d+$/.test(p.internal_chat_message_metadata_passthrough?.turn_id)) {
        const automatic=!turn&&!messages.length&&sideBoundary(meta,p);
        add(p.role,parts(p.content),p.phase,p.content);
        if(automatic)boundary=messages[0];
      }
    }
  },measure);
  check(!running, `${source?'来源会话':'主对话'}仍在运行或上一轮未结束。请等两边都空闲后重试。`);
  const versions=chain.map(s=>[s.file.path,sig(s.before)]);
  const inferred=source?inferInterruptions(frames):0;
  return {...file,meta,turns,turn,messages,boundary,callIds,size:before.size,versions,chain,state,lastUser,lastStatus,frames,inferred,lastOrdinal};
}

function difference(src,dst,kind) {
  if(kind!=='fork')return {messages:src.messages,skipped:0};
  const base=src.meta.history_base;
  const shared = id => !base && dst.turns.has(id);
  if (!base && src.turns.size && ![...src.turns].some(shared)) {
    check(src.meta.forked_from_ordinal_exclusive===0, '无法核对旧版 Fork 的共同回合，未写入。');
  }
  let split=false;
  for (const id of src.turns) {
    if (!shared(id)) split=true;
    else check(!split,'分支中有交错历史，无法安全合回。');
  }
  check(src.messages.every(m=>m.turn || base), '有消息缺少回合信息，未写入。');
  const messages=src.messages.filter(m=>!shared(m.turn));
  return {messages, skipped:src.messages.length-messages.length};
}

// Walk receipts backwards in time: A -> B only contributes to B -> C
// if it happened first. The direct pair is checked separately by cursor().
function checkOverlap(records,source,target){
  const left=new Set([source]),right=new Set([target]);
  for(let i=records.length-1;i>=0;i--){
    const r=records[i];
    if(r.source===source&&r.target===target)continue;
    if(left.has(r.target))left.add(r.source);
    if(right.has(r.target))right.add(r.source);
  }
  check(!left.has(target),'来源已合入过此主对话，反向合并会重复内容。请选择其他主对话。');
  check(!right.has(source),'主对话已通过其他会话合入过此来源，无法排除重复。');
  check(![...left].some(id=>right.has(id)),'两个会话合入过相同的来源，无法排除重复。请选择其他主对话。');
}

// Re-read the actual appended items; an RPC acknowledgement alone is not proof.
async function readBatch(file, record) {
  if(file.compressed || (record.rolloutId||record.target)!==file.rolloutId)return null;
  if(record.native)return nativeReceipt(file,record);
  const end=(await stat(file.path)).size;
  const output=[];
  await lines(file.path,record.offset,end,({type,payload:p})=>{
    if (type==='event_msg' && p?.type==='task_started') return false;
    if(type==='response_item'&&record.format===2) {
      output.push(p);
      if(output.length===record.count)return false;
    } else if (type==='response_item' && p?.type==='message' && ['user','assistant'].includes(p.role)) {
      output.push({role:p.role,text:parts(p.content),phase:phaseOf(p.phase)});
      if (output.length===record.count) return false;
    }
  });
  if(output.length!==record.count)return null;
  if(record.format===2)return signature(output)===record.digest?show(output):null;
  return hash(output.map(pair))===record.digest ? output : null;
}

const info = r => ({key:r.key,source:r.source,target:r.target,anchor:r.anchor,count:r.count,time:r.time,tools:r.tools||0,media:r.media||0,
  native:r.native?.turns.length||0,...(r.native?.context?{restore:true}:{})});
const prefix = messages => hash(messages.map(m=>[m.turn,m.role,m.text,m.phase]));
const isText=m=>!m.tool&&m.text.trim();

// Format 1 counted only visible text. Advance past the last verified text
// without re-inserting preceding tools out of order into a later turn.
async function cursor(previous,entries,dst) {
  let from=0,legacy=0,modern=false;
  const changed='已合回的历史发生变化，无法排除重复，未写入。';
  for(const r of previous) {
    if(r.format===2){
      modern=true;
      check(r.from===from && r.to<=entries.length && r.prefix===hash(entries.slice(0,r.to)),changed);
      from=r.to;
    }else{
      check(!modern&&r.from===legacy,changed);
      while(from<entries.length&&legacy<r.to)if(isText(entries[from++]))legacy++;
      check(legacy===r.to&&r.prefix===prefix(entries.slice(0,from).filter(isText)),changed);
    }
    check(await readBatch(dst,r),changed);
  }
  return {from,legacy};
}

export default function extension(ctx){
  return service(ctx,process.env.CODEX_HOME||join(homedir(),'.codex')).api;
}

export async function beforeLaunch(ctx) {
  if(!ctx?.codexHome||!ctx.stateDir||!isAbsolute(ctx.codexHome)||!isAbsolute(ctx.stateDir))return;
  const dataDir=launchDirectory(ctx);
  return applyScheduled(ctx.codexHome,dataDir,service({dataDir},ctx.codexHome).prepare,locate);
}

function service({dataDir, sessions, sessionQuery},home) {
  // Bound each UI reply independently of the size of a single image or
  // tool result. Only this short-lived snapshot crosses the bridge in parts.
  const transfers=new Map();
  function discard(id){
    clearTimeout(transfers.get(id)?.timer);
    transfers.delete(id);
  }
  function deliver(result){
    const json=JSON.stringify(result.messages);
    const bytes=Buffer.byteLength(json);
    if(bytes<=1024*1024)return result;
    check(bytes<=2*maxNativeBytes,'预览超过单次显示容量，未截断。');
    while(transfers.size>=2)discard(transfers.keys().next().value);
    const id=randomUUID();
    const timer=setTimeout(()=>discard(id),60000).unref();
    transfers.set(id,{json,offset:0,timer});
    const {messages,...metadata}=result;
    return {...metadata,transfer:{id,length:json.length,count:messages.length}};
  }
  function readChunk({id,offset}){
    const entry=transfers.get(id);
    check(entry&&entry.offset===offset,'预览已失效，请重新打开。');
    const {json}=entry;
    let end=Math.min(json.length,offset+512*1024);
    // A boundary inside a surrogate pair is not valid across JSON transports.
    if(/[\uD800-\uDBFF]/.test(json[end-1]))end--;
    entry.offset=end;
    if(end===json.length)discard(id);
    return {offset,text:json.slice(offset,end)};
  }
  const journal = key=>join(dataDir,`merge-${key}.json`);
  const pending = id=>join(dataDir,`pending-${id}.json`);
  const load = async file=>JSON.parse(await readFile(file,'utf8'));
  const records = async () => {
    const names=(await readdir(dataDir)).filter(n=>/^merge-[0-9a-f]{64}\.json$/.test(n));
    const list=await Promise.all(names.map(n=>load(join(dataDir,n))));
    // Keep the original context receipt on disk for crash recovery, but count
    // the range only once after its display-only supplement is committed.
    const replaced=new Set();
    for(const r of list){
      const c=r.native?.context;
      if(!c)continue;
      const old=list.find(x=>x.key===c.key);
      check(old&&!old.native&&old.offset===c.offset&&!replaced.has(c.key)&&
        ['source','target','rolloutId','from','to','count','prefix','digest'].every(k=>r[k]===old[k]),
        '原生补全回执不一致，已暂停写入。');
      replaced.add(c.key);
    }
    return list.filter(r=>!replaced.has(r.key)).sort((a,b)=>a.time-b.time);
  };
  async function recover(dst) {
    let r;
    try { r=await load(pending(dst.id)); } catch(e) { if (e.code==='ENOENT') return; throw e; }
    check(/^[0-9a-f]{64}$/.test(r.key)&&r.target===dst.id && await readBatch(dst,r),uncertain);
    await rename(pending(dst.id),journal(r.key));
  }
  async function verifyActive(src,dst) {
    if(!src.state.extras.length||typeof sessions?.list!=='function')return;
    const list=await sessions.list({limit:50});
    for(const file of [src,dst]) {
      const match=list?.data?.find(t=>t.id===file.id);
      if(!match)continue; // Older threads may not be in the recent page.
      check(!['active','running'].includes(match.status?.type),'会话仍在运行，请稍后重试。');
      if(match.path)check(normal(await realpath(match.path))===file.path,
        'App 与本机索引指向不同版本，无法核对当前历史。请重新打开会话。');
    }
  }
  async function plan(id,{full=true,committing=false,restore=false,checkpoint,target:selection,allowChoice=false}={}) {
    check(typeof id==='string'&&uuid.test(id),'请输入本地会话的链接或 ID。');
    let inventory;
    const files=()=>inventory??=rolloutFiles(home);
    if(selection!=null){
      check(typeof selection==='string'&&uuid.test(selection),'请输入有效的主对话链接或 ID。');
      selection=selection.toLowerCase();
      check(selection!==id.toLowerCase(),'来源与主对话不能是同一会话。');
    }
    const sourceFile=await locate(home,id);
    const {target:original,kind:relation,chain}=await discover(home,sourceFile,files,!!selection||allowChoice);
    const target=selection??original;
    if(!target){
      check(allowChoice&&!committing,'请先选择主对话。');
      return {needsTarget:true,source:id,sourceTitle:String(await sessionQuery.readTitle(id)||'未命名会话').slice(0,180)};
    }
    const custom=target!==original,kind=custom?'custom':relation;
    const src=await readThread(home,sourceFile,true,files,chain);
    check(committing || !busy.has(target),'该主对话正在合回中。');
    const file=await locate(home,target);
    check(!file.archived, '主对话已归档，请先将它取消归档。');
    check(!file.compressed, '主对话处于压缩状态，请先打开主对话再试。');
    // A different destination must not turn inherited Fork history into
    // "new" messages. Resolve the split against the real parent as before.
    let parent;
    if(relation==='fork'){
      const base=custom?await locate(home,original):file;
      await verifyBase(home,src,base,files);
      if(custom&&!src.meta.history_base)parent=await readThread(home,base,false,files);
    }
    await recover(file);
    const saved=await records();
    if(custom||saved.some(r=>r.confirmedTarget&&r.target===id))checkOverlap(saved,id,target);
    const previous=saved.filter(r=>r.source===id && r.target===target).sort((a,b)=>a.to-b.to);
    // For a fully consumed link the receipt identifies the exact range. No
    // need to deserialize every older turn (potentially gigabytes) to report 0.
    const last=previous.at(-1);
    const whole=relation!=='fork';
    const consumed=whole&&last?.format===2&&last.to===src.messages.length;
    let dst;
    const boundaryOnly=src.boundary&&src.messages.length===1&&!src.turns.size;
    if(consumed||checkpoint||boundaryOnly){
      const chain=await segments(home,file,files);
      const state=await revision(home,file.id,chain,await files(),false);
      const leaf=chain.at(-1);
      dst={...file,meta:leaf.meta,state,chain,size:leaf.before.size,turn:last?.anchor,
        versions:chain.map(s=>[s.file.path,sig(s.before)]),turns:new Set()};
      if(checkpoint){
        check(!restore&&(chain.length>1||whole&&!previous.length&&dst.size>128*1024*1024&&
          file.rolloutId===target&&!leaf.meta.history_base),unchanged);
        dst.checkpoint=checkpoint;
        await verifyTimeline(home,src,dst);
      }
    }else dst=await readThread(home,file,false,files);
    await verifyActive(src,dst);
    const diff=difference(src,parent??dst,relation);
    if(custom){
      check(![...src.chain,...dst.chain].some(s=>s.meta.source?.subagent),'不能自定义合并子代理的会话。');
      check(parentOf(dst.chain[0].meta)!==id&&!diff.messages.some(m=>m.turn&&dst.turns.has(m.turn)),
        '主对话已包含来源回合，无法排除重复。请选择其他主对话。');
    }
    const {from,legacy}=await cursor(previous,diff.messages,dst);
    const candidate=consumed&&previous.length===1&&!last.native&&last.from===0&&last.count===from&&from>0;
    if(restore)check(candidate&&full,'只能补全已完整追加且没有新增内容的单批非 Fork 会话。');
    // Keep the pre-1.6.1 receipt cursor and tool IDs stable, excluding only
    // the verified boundary from both append modes.
    const tail=diff.messages.slice(restore?0:Math.max(from,src.boundary?1:0));
    const {items,media,tools,missing,unpaired}=bundle(tail,id,full);
    const bytes=Buffer.byteLength(JSON.stringify(items));
    check(bytes<maxNativeBytes,'待合回内容已达到单次原生写入上限 32 MiB，未写入或截断。');
    check(!consumed||restore||!items.length,unchanged);
    // An offline checkpoint is accepted only for the exact input and target
    // bytes that passed collision detection at preview and confirmation.
    if(!restore&&!checkpoint)check(!items.some(p=>p.call_id&&dst.callIds.has(p.call_id)),'主对话中已有相同的工具记录，无法排除重复，未写入。');
    const digest=signature(items),fingerprint=hash(diff.messages);
    if(restore)check(last.digest===digest&&last.prefix===fingerprint&&last.count===items.length&&
      last.tools===tools&&last.media===media&&last.rolloutId===file.rolloutId,'原上下文与来源不完全一致，不能补全。');
    const key=hash([id,target,kind,src.versions,src.state,dst.versions,dst.state,from,fingerprint,full,digest]);
    const record={format:2,key,source:id,target,rolloutId:dst.rolloutId,anchor:dst.turn,offset:dst.size,from,to:diff.messages.length,
      count:items.length,digest,prefix:fingerprint,tools:full?tools:0,media:full?media:0};
    if(custom)record.confirmedTarget=target;
    if(restore)record.from=0;
    return {src,dst,kind,original,relation,record,items,bytes,skipped:diff.skipped,media,tools,missing,unpaired,legacy,tail,
      prior:restore?null:diff.messages[from-1],context:restore?last:null,canRestore:candidate&&!restore,
      contextOnly:!restore&&previous.some(r=>!r.native)};
  }
  const busy = new Set();
  async function recheck(src,dst){
    const inventory=await rolloutFiles(home);
    for(const t of [src,dst]){
      const state=await revision(home,t.id,t.chain,inventory,t===src);
      check(hash(state)===hash(t.state),unchanged);
    }
    await verifyActive(src,dst);
    const [s,d]=await Promise.all([locate(home,src.id),locate(home,dst.id)]);
    check(s.path===src.path&&s.archived===src.archived&&d.path===dst.path&&!d.archived,unchanged);
    for(const [path,version] of [...src.versions,...dst.versions])check(sig(await stat(path))===version,unchanged);
  }
  async function makeNative(p,scheduledDigest){
    const {src,dst,context}=p;
    if(context)await verifyTimeline(home,src,dst,context);
    const {native,suffix,exceptions}=nativeBatch(p);
    if(!context||exceptions.length)await verifyTimeline(home,src,dst,context,exceptions);
    // At launch the queued digest is bound into the plan key and must still
    // match the complete file under the writer lock before replacement.
    const before=scheduledDigest??await fileHash(dst.path,dst.size,true);
    const sourceHashes=[];
    for(const {file,before} of src.chain){
      check(before.size<=128*1024*1024,'来源历史片段超过 128 MiB，无法安排原生合并。');
      sourceHashes.push({path:file.path,digest:await fileHash(file.path,before.size)});
    }
    for(const {file,before} of dst.chain.slice(0,-1)){
      sourceHashes.push({path:file.path,digest:await fileHash(file.path,before.size)});
    }
    const largeLink=p.relation!=='fork'&&!context&&!p.record.from&&dst.size>128*1024*1024;
    const checkpoint=largeLink||(!context&&dst.chain.length>1)?dst.projection:undefined;
    const key=hash(['offline-v1',p.record.key,before,sourceHashes,native,...(checkpoint?[checkpoint]:[])]);
    const record={...p.record,key,before,native,checkpoint};
    return {src,dst,record,sourceHashes,suffix,exceptions,recheck:async()=>{
      await verifyTimeline(home,src,dst,context,exceptions);
      if(checkpoint)check(checkpoint===dst.projection,unchanged);
      if(context)check(hash(await load(journal(context.key)))===hash(context),unchanged);
      await recheck(src,dst);
    }};
  }
  async function prepare({source,target,key,confirmedTurn,confirmedTarget,restore},scheduledDigest,checkpoint){
    check(uuid.test(source)&&uuid.test(target)&&/^[a-f0-9]{64}$/.test(key),'请先预览。');
    check(confirmedTarget==null||confirmedTarget===target,unchanged);
    const p=await plan(source,{committing:true,restore:restore===true,checkpoint,target:confirmedTarget});
    check(p.record.target===target&&p.items.length,unchanged);
    check(!p.src.state.extras.length||p.src.turn&&confirmedTurn===p.src.turn,'请核对来源的当前末轮。');
    const native=await makeNative(p,scheduledDigest);
    check(native.record.key===key,unchanged);
    return native;
  }
  function available(source,target){
    const reason=conflict(queued(dataDir),source,target);
    if(reason)throw Error(reason);
  }
  function reserve(source,target){
    check(uuid.test(source)&&uuid.test(target)&&source!==target,'请先预览。');
    check(!busy.has(target)&&!busy.has(source),'该会话正在合回中。');
    available(source,target);
    busy.add(source);
    busy.add(target);
    return ()=>{busy.delete(source);busy.delete(target);};
  }
  async function scheduleNative(request){
    check(request?.acceptBackup===true,'请先确认离线合并和本地备份。');
    const release=reserve(request.source,request.target);
    try{
      const native=await prepare(request);
      await native.recheck();
      return await schedule(dataDir,home,native.record,request.confirmedTurn);
    }finally{release();}
  }
  async function commit({source,target,key,full=true,confirmedTurn,confirmedTarget}) {
    check(uuid.test(target)&&uuid.test(source)&&!/[^a-f0-9]/.test(key) && key.length===64,'请先预览。');
    check(confirmedTarget==null||confirmedTarget===target,unchanged);
    const release=reserve(source,target);
    try {
      const {src,dst,record,items,bytes}=await plan(source,{full:full!==false,committing:true,target:confirmedTarget});
      check(record.target===target && record.key===key && items.length,unchanged);
      // Only live appends cross the sessions RPC. Offline writes are bounded
      // by the actual serialized timeline size in nativeBatch.
      check(bytes<appendLimit,appendError(bytes));
      check(!src.state.extras.length||src.turn&&confirmedTurn===src.turn,'来源存在多个版本，请先核对并确认当前末轮。');
      record.time=Date.now();
      const lock=pending(target);
      await writeFile(lock,JSON.stringify(record),{flag:'wx'});
      try {
        await recheck(src,dst);
        available(source,target);
      } catch(e) { await unlink(lock); throw e; }
      let failure;
      try {
        await sessions.append(target,items);
      } catch(e) { failure=String(e?.message||e); }
      for (const delay of [0,150,450,900,1700]) {
        if (delay) await wait(delay);
        if (await readBatch(dst,record)) {
          check((await locate(home,target)).path===dst.path,uncertain);
          await rename(lock,journal(key));
          return info(record);
        }
        if (failure && /not (found|loaded|initialized)|no such thread|unknown thread|未加载|找不到会话/i.test(failure)
            && sig(await stat(dst.path))===dst.versions.at(-1)[1]) {
          await unlink(lock);
          throw Error('原主对话尚未加载。请先打开主对话，保持它打开再合回。');
        }
      }
      if (failure && !/time.?out|超时|disconnected|closed|中断/i.test(failure) && sig(await stat(dst.path))===dst.versions.at(-1)[1]) {
        await unlink(lock);
        throw Error('追加失败，主对话没有变化。请打开主对话后重试。');
      }
      throw Error(uncertain);
    } finally { release(); }
  }
  const api={
    readChunk,
    async listLocal({query='',exclude,offset=0}={}){
      check(typeof query==='string'&&Number.isSafeInteger(offset)&&offset>=0,'搜索条件无效。');
      const term=query.trim().toLowerCase();
      const rows=(await catalog(home)).filter(r=>!r.archived&&r.id!==exclude&&uuid.test(r.id)&&
        (r.id.toLowerCase().includes(term)||String(r.label||'').toLowerCase().includes(term)));
      const items=rows.slice(offset,offset+40).map(r=>({id:r.id,title:(r.label||'未命名会话').slice(0,180),updatedAt:r.t}));
      return {items,total:rows.length};
    },
    async nativeJobs(){
      const title=async id=>{
        if(id)try{return String(await sessionQuery.readTitle(id)||'').slice(0,180);}catch{}
        return '';
      };
      return Promise.all(queued(dataDir).map(async job=>({
        ...summary(job),sourceTitle:await title(job.source),targetTitle:await title(job.target)
      })));
    },
    async branches({source}={}) {
      if(source)check(uuid.test(source),'会话 ID 无效。');
      const rows=await catalog(home,source);
      const byId=new Map(rows.map(row=>[row.id,row]));
      const items=[];
      let unavailable=0,inventory;
      const files=()=>inventory??=rolloutFiles(home);
      if(source&&!rows.length)await lookup(home,source);
      for(const row of rows.filter(r=>!r.archived).slice(0,200)) {
        try {
          const src=await locate(home,row.id,row);
          const {meta,kind,target,chain}=await discover(home,src,files);
          const parent=byId.get(target)??(source?await lookup(home,target):null);
          if(!parent||parent.archived){unavailable++;continue;}
          const dst=await locate(home,target,parent);
          await header(dst);
          if(kind==='fork')await verifyBase(home,{...src,meta},dst,files);
          const state=await revision(home,row.id,chain,await files(),true);
          items.push({id:row.id,kind,review:!!state.extras.length,title:(row.label||'未命名会话').slice(0,180),updatedAt:row.t,
            target,targetTitle:(parent.label||'未命名主对话').slice(0,180)});
        } catch(e) {
          if(source)throw e;
          if(!/请选择首条消息/.test(e.message))unavailable++;
        }
      }
      const jobs=queued(dataDir).map(summary);
      return {items,unavailable,jobs,job:source?jobs.find(j=>j.source===source)??null:jobs[0]??null};
    },
    async index() {
      check(typeof sessions?.append==='function','当前 Codex++ 不支持追加会话消息。');
      const {DatabaseSync}=await import('node:sqlite');
      check(DatabaseSync,'本机 Node 版本不支持只读会话索引。');
      return Promise.all((await records()).map(async r=>{
        if(!r.native)return info(r);
        const target=await locate(home,r.target).catch(()=>null);
        const verified=target?.rolloutId===r.rolloutId&&!target.compressed&&await projected(home,r);
        return {...info(r),verified};
      }));
    },
    async preview({source,target,full=true,restore=false,allowChoice=false}) {
      const p=await plan(source,{full:full!==false,restore:restore===true,target,allowChoice:allowChoice===true});
      if(p.needsTarget)return p;
      const {record,kind,items,skipped,media,tools,missing,unpaired,legacy,src}=p;
      let native,nativeError;
      if(full!==false&&items.length)try{
        const {record:r,exceptions}=await makeNative(p);
        native={key:r.key,turns:r.native.turns.length,internal:r.native.internal,terminal:r.native.terminal||0,contextOnly:p.contextOnly,
          targetBytes:p.dst.size,targetSegments:p.dst.chain.length,superseded:p.dst.superseded||0,
          resumed:r.native.resumed||0,inferred:r.native.inferred||0,scripts:r.native.scripts||0,blocked:r.native.blocked||0,
          late:exceptions.filter(e=>e.reason==='late').length,absent:exceptions.filter(e=>e.reason==='process').length,
          patchFailures:exceptions.filter(e=>e.reason==='patch').length,
          restore:!!p.context,failed:r.native.turns.filter(t=>t.status==='failed').length};
      }catch(e){nativeError=e.message;}
      if(!items.length&&p.contextOnly&&!p.canRestore&&!(src.boundary&&record.to===1))nativeError='之前已追加到上下文的内容不会重复写入。仅支持补全单批完整追加的非 Fork 会话。';
      const title=async id=>String((await sessionQuery.readTitle(id))||'未命名会话').slice(0,180);
      const [a,b]=await Promise.all([title(source),title(record.target)]);
      const revision={ordinals:src.state.ordinals,other:src.state.extras.length,turn:src.turn,
        interrupted:src.lastStatus==='turn_aborted',lastUser:src.lastUser?.slice(0,120)};
      return deliver({source,target:record.target,kind,original:p.original,relation:p.relation,segments:src.versions.length,key:record.key,sourceTitle:a,targetTitle:b,messages:show(items),
        skipped,merged:record.from-(src.boundary&&record.from?1:0),sideBoundary:!!src.boundary,
        media,tools,full:full!==false,revision,missing,unpaired,legacy,native,nativeError,canRestore:p.canRestore,
        appendError:p.context?null:appendError(p.bytes),
        blocked:conflict(queued(dataDir),source,record.target)});
    },
    commit,
    scheduleNative,
    async cancelNative(request){return cancel(dataDir,request);},
    async view({key}) {
      check(/^[0-9a-f]{64}$/.test(key),'无效的合回记录。');
      const r=await load(journal(key));
      const messages=await readBatch(await locate(home,r.target),r);
      check(messages,'原主对话内容已变化，无法核对这次合回。');
      return deliver({messages,...info(r),...(r.native?{verified:await projected(home,r),
        backup:join(dataDir,'native-backups',r.key+'.bak')}: {})});
    },
  };
  return {prepare,api};
}
