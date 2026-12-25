import {createHash} from 'node:crypto';
import {open} from 'node:fs/promises';
import {join,win32} from 'node:path';
import {show,signature} from './items.mjs';
import {maxTarget} from './files.mjs';

export const sha=data=>createHash('sha256').update(data).digest('hex');
export const maxNativeBytes=32*1024*1024;
const check=(ok,reason)=>{if(!ok)throw Error(reason);};
const idFor=seed=>sha(JSON.stringify(seed)).slice(0,32).replace(
  /^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/,'$1-$2-5$3-8$4-$5');
const cards=new Set(['McpToolCall','CommandExecution','FileChange','WebSearch','DynamicToolCall','ImageGeneration']);
const trimFields=(p,fields)=>Object.fromEntries(fields.filter(k=>p[k]!=null).map(k=>[k,p[k]]));

// Keep the native events separate from the v1.2 prefix fingerprint. Older
// context-only receipts must still be recognized when switching modes.
export function capture(frames,turn,row) {
  const p=row.payload;
  if(row.type==='event_msg'&&p.type==='task_started'){
    if(frames.has(turn))frames.get(turn).invalid=true;
    else frames.set(turn,{start:row,cards:new Map(),times:[],invalid:false});
    return;
  }
  const f=frames.get(turn);
  if(!f)return;
  if(row.type==='response_item'&&/^auto-compact-\d+$/.test(p.internal_chat_message_metadata_passthrough?.turn_id))
    f.injected=f.invalid=true;
  if(row.type!=='event_msg')return;
  if(['task_complete','turn_aborted'].includes(p.type)){
    if(f.end||p.turn_id!==turn)f.invalid=true;
    f.end=row;
    return;
  }
  if(p.type==='item_started'&&p.item?.type==='FileChange'){
    (f.startedPatches??=new Set()).add(p.item.id);
    return;
  }
  if(p.type==='item_started'&&p.item?.type==='CommandExecution'){
    (f.startedCommands??=new Set()).add(p.item.id);
    return;
  }
  if(p.type!=='item_completed'||!p.item)return;
  const late=f.end&&p.turn_id===turn&&p.item.type==='CommandExecution'&&
    p.item.source==='unified_exec_startup'&&p.item.status==='completed'&&row.ordinal>f.end.ordinal;
  if(f.end&&!late||p.turn_id&&p.turn_id!==turn)f.invalid=true;
  if(['UserMessage','AgentMessage'].includes(p.item.type)&&
    (p.item.type==='UserMessage'||!Array.isArray(p.item.content)||
      p.item.content.some(c=>typeof c.text==='string'&&c.text.trim())))f.times.push({timestamp:row.timestamp,ordinal:row.ordinal,
    id:p.item.id,type:p.item.type,thread:p.thread_id,turn:p.turn_id,
    ...trimFields(p,['started_at_ms','completed_at_ms'])});
  if(cards.has(p.item.type)){
    if(!p.item.id||f.cards.has(p.item.id))f.invalid=true;
    f.cards.set(p.item.id,row);
  }
}

function recoverMcp(card,result){
  const blocks=result?.output;
  if(!Array.isArray(blocks)||!blocks.some(c=>c.type==='input_image'))return card;
  const content=[];
  for(const [index,b] of blocks.entries()){
    if(b.type==='input_text'){
      if(!index&&/^Wall time: [0-9.]+ seconds\r?\nOutput:$/.test(b.text))continue;
      content.push({type:'text',text:b.text});
    }else{
      const match=/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([a-z0-9+/]+=*)$/i.exec(b.image_url);
      check(match,'无法还原工具图片。');
      content.push({type:'image',mimeType:match[1],data:match[2]});
    }
  }
  return {...card,result:{content,isError:card.result?.isError===true}};
}

function visibleTool(card,id,p,result,ordinal){
  if(p.type==='image_generation_call'){
    return {type:'ImageGeneration',id,status:p.status,result:p.result.replace(/^data:image\/[\w.+-]+;base64,/i,''),
      ...(p.revised_prompt?{revised_prompt:p.revised_prompt}:{})};
  }
  if(!card){
    // Internal discovery has no native activity card in the original thread.
    if(p.type==='tool_search_call')return null;
    throw Error(`缺少 ${p.name||p.type} 对应的原生工具卡片。（来源序号 ${ordinal}）`);
  }
  const item={...card,id};
  if(item.type==='McpToolCall'){
    delete item.mcp_app_ui;
    delete item.mcp_app_resource_uri;
    delete item.app_context;
    return recoverMcp(item,result);
  }
  if(item.type==='CommandExecution')check(/^file:\/\//i.test(item.cwd),'命令目录格式不支持原生合并。');
  return item;
}

const builtin=(p,name)=>p.type==='function_call'&&p.name===name&&(!p.namespace||p.namespace==='functions');

// A unified exec card belongs to exec_command, not to each poll. Its completion
// event can arrive before or after the last write_stdin response.
function terminalSession(p){
  let args;
  try{args=JSON.parse(p.arguments);}catch{return;}
  if(Number.isSafeInteger(args?.session_id)&&args.session_id>=0&&
     (args.chars===undefined||typeof args.chars==='string'))return String(args.session_id);
}

function runningSession(result){
  if(typeof result?.output!=='string')return;
  return /^(?:Chunk ID: [a-f0-9]+\r?\n)?Wall time: [\d.]+ seconds\r?\nProcess running with session ID (\d+)\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n/.exec(result.output)?.[1];
}

// Reproduce the display formatter's alternating quoted spans as data only.
function displayWord(cmd){
  if(/^[a-zA-Z0-9_./:+-]+$/.test(cmd))return cmd;
  let word='',start=0;
  while(start<cmd.length){
    let single=true,double=cmd[start]!=='^',end=start;
    while(end<cmd.length){
      const c=cmd[end];
      if(c==='^'&&end!==start)break;
      if(c==="'"||c==='\\')single=false;
      if('!$`'.includes(c))double=false;
      if(!single&&!double)break;
      end++;
    }
    const part=cmd.slice(start,end);
    word+=/['\\]/.test(part)?JSON.stringify(part).replaceAll('\\n','\n').replaceAll('\\r','\r').replaceAll('\\t','\t'):"'"+part+"'";
    start=end;
  }
  return word;
}

const shellStart=/^`(?:"(?:[^"\r\n]*[\\/])?(?:pwsh|powershell)(?:\.exe)?"|(?:pwsh|powershell)(?:\.exe)?) (?:-NoProfile )?-Command /i;
// Codex clips the outer diagnostic, possibly halfway through an escape.
// Decode only the intact shell prefix and compare both ends and the gap.
function clippedRefusal(cmd,output,prefix){
  const sep=' -Command ',end=output.indexOf(sep)+sep.length;
  if(end<=prefix.length||end>=450||cmd.length>65536)return false;
  const reason=JSON.parse(output.slice(prefix.length,end)+'"');
  const head=JSON.parse(reason.slice('Rejected('.length)+'"');
  if(shellStart.exec(head)?.[0]!==head)return false;
  const text=head+displayWord(cmd)+'` rejected: blocked by policy';
  const full=Array.from(prefix+JSON.stringify('Rejected('+JSON.stringify(text)+')')+' }');
  return full.length>900&&output===full.slice(0,450).join('')+`…${full.length-900} chars truncated…`+full.slice(-450).join('');
}

// A pre-spawn refusal is a tool result, not a CommandExecution. The two
// quoted strings in the diagnostic wrap a display-only shell invocation.
// Compare its final argument literally; never evaluate the command.
function blockedCommand(p,result){
  const output=result?.output,prefix='exec_command failed: CreateProcess { message: ';
  if(!builtin(p,'exec_command')||result?.type!=='function_call_output'||typeof output!=='string'||
    !output.startsWith(prefix)||!output.endsWith(' }'))return false;
  try{
    const {cmd}=JSON.parse(p.arguments);
    if(typeof cmd!=='string'||!cmd.trim())return false;
    if(/…[1-9]\d* chars truncated…/.test(output)&&clippedRefusal(cmd,output,prefix))return true;
    const reason=JSON.parse(output.slice(prefix.length,-2));
    if(!reason.startsWith('Rejected(')||!reason.endsWith(')'))return false;
    const text=JSON.parse(reason.slice('Rejected('.length,-1));
    if(typeof text!=='string')return false;
    const match=shellStart.exec(text),suffix='` rejected: blocked by policy';
    if(!match||!text.endsWith(suffix))return false;
    // The formatter switches quoting styles inside a single argument when
    // it encounters apostrophes or dollar signs, including in multiline text.
    const word=text.slice(match[0].length,-suffix.length),parts=/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|([a-zA-Z0-9_./:=+,-]+)/gy;
    let decoded='';
    while(parts.lastIndex<word.length){
      const part=parts.exec(word);
      if(!part)return false;
      decoded+=part[1]??part[2]?.replace(/\\(["\\$`])/g,'$1')??part[3];
    }
    return decoded===cmd;
  }catch{return false;}
}

// A context mismatch can be followed by a successful retry in the same
// turn. Compare the reported file and preimage with the attempted edit;
// never open a path from a tool result or fabricate a FileChange.
function patchMismatch(input,output){
  const prefix='apply_patch verification failed: Failed to find expected lines in ';
  if(!output.startsWith(prefix))return false;
  const [header,...expected]=output.slice(prefix.length).replaceAll('\r\n','\n').trimEnd().split('\n');
  if(!header.endsWith(':')||!expected.length)return false;
  const file=win32.normalize(header.slice(0,-1)).toLowerCase();
  const lines=input.replaceAll('\r\n','\n').trimEnd().split('\n');
  if(lines[0]!=='*** Begin Patch'||lines.at(-1)!=='*** End Patch')return false;
  let match=false,old=[];
  const wanted='\n'+expected.join('\n')+'\n';
  for(const line of lines){
    if(line.startsWith('*** ')||line.startsWith('@@')){
      if(match&&old.length&&('\n'+old.join('\n')+'\n').includes(wanted))return true;
      old=[];
      if(line.startsWith('*** ')){
        const name=/^\*\*\* Update File: (.+)$/.exec(line)?.[1];
        const path=name&&win32.normalize(name).toLowerCase();
        match=!!path&&(file===path||!win32.isAbsolute(path)&&file.endsWith('\\'+path));
      }
    }else if(match&&(line.startsWith(' ')||line.startsWith('-')||!line))old.push(line.slice(1));
  }
  return false;
}

// An empty @@ block followed by another file header is rejected by the
// parser before a FileChange starts. Match the one-based line and diagnostic
// verbatim; a generic failure string is not evidence for this exception.
const invalidHunk='apply_patch verification failed: invalid hunk';
function emptyUpdateHunk(input,output){
  const match=/^ at line ([1-9]\d*), Unexpected line found in update hunk: /.exec(output.slice(invalidHunk.length));
  if(!match)return false;
  const lines=input.replaceAll('\r\n','\n').trimEnd().split('\n');
  const i=Number(match[1])-1;
  if(i<3||i>=lines.length-1||lines[0]!=='*** Begin Patch'||lines.at(-1)!=='*** End Patch'||
    !/^@@(?: .*)?$/.test(lines[i-1])||!/^\*\*\* (?:Update|Add|Delete) File: \S/.test(lines[i]))return false;
  let parent=i-2;
  while(parent>0&&!lines[parent].startsWith('*** '))parent--;
  if(!/^\*\*\* Update File: \S/.test(lines[parent]))return false;
  return output.replace(/\r?\n$/,'')===invalidHunk+match[0]+
    `'${lines[i]}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`;
}

function absentActivity(m,p,result,frame,f,group){
  if(p.type==='custom_tool_call'&&p.name==='apply_patch'&&
    (!m.originalNamespace||m.originalNamespace==='functions')&&result?.type==='custom_tool_call_output'&&
    typeof result.output==='string'&&result.output.startsWith('apply_patch verification failed: ')){
    const [out]=group.find(([,item])=>item===result)??[];
    check(out&&out.item.call_id===m.item.call_id&&f.start.ordinal<m.ordinal&&m.ordinal<out.ordinal&&
      out.ordinal<f.end.ordinal&&!f.startedPatches?.has(m.item.call_id),'无法核对补丁校验结果与原生卡片。');
    if(result.output.startsWith(invalidHunk)){
      if(emptyUpdateHunk(p.input,result.output))return 'patch';
    }else if(frame.status==='failed'||patchMismatch(p.input,result.output))return 'patch';
  }
  if(frame.status==='failed'&&builtin(p,'exec_command')&&runningSession(result))return 'process';
}

// A crash can leave the old turn open even though Codex explicitly resumed it.
// Use the retry start as an exclusive bound, never as a claimed completion time.
// This is only a candidate until verifyTimeline checks both physical index rows.
export function inferInterruptions(frames){
  const attributed=(f,trigger)=>{
    const p=f.start.payload,a=p.turn_attribution;
    return p.root_turn_id===p.turn_id&&a?.turn_trigger===trigger&&
      a.turn_id===p.turn_id&&a.root_turn_id===p.turn_id&&a.parent_turn_id===null&&a.initiating_agent_path===null;
  };
  let prior,count=0;
  for(const [turn,f] of frames){
    if(prior&&!f.invalid&&!f.injected&&f.end&&f.end.payload.root_turn_id===turn&&
      attributed(f,'resume_interrupted_task')&&!f.times.some(x=>x.type==='UserMessage')&&
      (f.times.length||f.cards.size)&&prior.start.ordinal<f.start.ordinal&&f.start.ordinal<f.end.ordinal&&
      Date.parse(prior.start.timestamp)<=Date.parse(f.start.timestamp)&&Date.parse(f.start.timestamp)<=Date.parse(f.end.timestamp)){
      const id=prior.start.payload.turn_id;
      prior.interruptedBy=turn;
      prior.end={ordinal:f.start.ordinal,timestamp:f.start.timestamp,
        payload:{type:'turn_aborted',turn_id:id,root_turn_id:id,reason:'interrupted'}};
      count++;
    }
    const open=!f.end&&!f.invalid&&!f.injected&&attributed(f,'composer')&&f.times[0]?.type==='UserMessage';
    prior=open&&[...(f.startedPatches??[])].every(id=>f.cards.get(id)?.payload.item.type==='FileChange')?f:null;
  }
  return count;
}

// A resumed task may contain only calls, or only an assistant answer.
// An uninterrupted chain must start at a real user turn and pass through
// failed/interrupted attempts, including retries with no visible content.
function resumeParents(frames){
  const parents=new Map();
  let previous;
  for(const [turn,f] of frames){
    const start=f.start.payload,a=start.turn_attribution;
    const user=f.times.some(x=>x.type==='UserMessage');
    const continued=previous&&(previous.end.ordinal<f.start.ordinal||previous.interruptedBy===turn)&&
      start.turn_id===turn&&start.root_turn_id===turn&&
      a?.turn_trigger==='resume_interrupted_task'&&a.turn_id===turn&&a.root_turn_id===turn&&
      a.parent_turn_id==null&&a.initiating_agent_path==null&&!user;
    if(continued)parents.set(turn,previous.start.payload.turn_id);
    const anchored=continued||user&&a?.turn_trigger!=='resume_interrupted_task';
    previous=anchored&&!f.invalid&&(f.end?.payload.error||f.end?.payload.type==='turn_aborted')?f:null;
  }
  return parents;
}

function verifyFrameIndex(db,src,turn,rollout,imported=false){
  const problem=imported?'来源会话中缺少字节位置的回合无法与已合回的原生消息和工具卡片核对。':
    '自动续跑回合与来源原生索引不一致，未写入。';
  const f=src.frames.get(turn);
  check(f?.end&&!f.invalid,problem);
  const r=db.prepare(`SELECT first_user_item_id,root_turn_id FROM thread_turns WHERE thread_id=? AND turn_id=?`)
    .get(rollout,turn);
  const rows=db.prepare(`SELECT item_id,item_type,rollout_ordinal FROM thread_items
    WHERE thread_id=? AND turn_id=? AND (? OR item_type!='reasoning') ORDER BY rollout_ordinal`)
    .all(rollout,turn,Number(imported));
  const expected=[...f.times,...Array.from(f.cards,([id,row])=>({id,type:row.payload.item.type,
    ordinal:row.ordinal,thread:row.payload.thread_id,turn:row.payload.turn_id}))]
    .sort((a,b)=>a.ordinal-b.ordinal);
  const firstUser=f.times.find(x=>x.type==='UserMessage');
  // A transplanted user turn has no turn_attribution. Codex can project
  // its root as NULL even though both envelopes identify the same root.
  // Only accept our deterministic first item, never a rootless retry.
  const start=f.start.payload,a=start.turn_attribution;
  const envelope=start.turn_id===turn&&start.root_turn_id===turn&&f.end.payload.root_turn_id===turn;
  const mergedUser=envelope&&a===undefined&&firstUser&&firstUser===expected[0]&&firstUser.id===idFor([turn,0]);
  if(imported){
    const retry=envelope&&!firstUser&&a?.turn_trigger==='resume_interrupted_task'&&
      a.turn_id===turn&&a.root_turn_id===turn&&a.parent_turn_id===null&&a.initiating_agent_path===null;
    check(/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/.test(turn)&&
      (mergedUser||retry)&&expected.length>0,problem);
  }
  check(r?.first_user_item_id===(firstUser?.id??null)&&(r.root_turn_id===turn||r.root_turn_id===null&&mergedUser)&&
    rows.length===expected.length&&
    rows.every((row,i)=>{
      const item=expected[i];
      return item.thread===src.id&&item.turn===turn&&item.id===row.item_id&&item.ordinal===row.rollout_ordinal&&
        item.type[0].toLowerCase()+item.type.slice(1)===row.item_type;
    }),problem);
}

// The built-in script tool has no wrapper card. A nested command has its
// own exec-UUID. Require a single in-range card with the exact result.
function scriptActivity(src,turn,f,m,p,result,outputOrdinal){
  const blocks=result?.output;
  check(!m.originalNamespace&&Array.isArray(blocks)&&blocks.length>=1&&blocks.every(b=>b.type==='input_text')&&
    /^Script completed\r?\nWall time [0-9]+(?:\.[0-9]+)? seconds\r?\nOutput:\r?\n$/.test(blocks[0].text)&&
    m.ordinal<outputOrdinal&&outputOrdinal<f.end.ordinal,'无法核对自动续跑中的脚本返回。');
  const nested=[...f.cards.values()].filter(row=>row.ordinal>m.ordinal&&row.ordinal<outputOrdinal);
  if(!nested.length){
    check(!/\btools\s*\.\s*exec_command\b/.test(p.input),'自动续跑中的脚本缺少命令卡片。');
    return null;
  }
  const row=nested[0],item=row.payload.item;
  let data;
  try{data=JSON.parse(blocks[1]?.text);}catch{}
  const cmd=Array.isArray(item.command)&&item.command.at(-1);
  check(nested.length===1&&blocks.length===2&&item.type==='CommandExecution'&&item.source==='unified_exec_startup'&&
    /^exec-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(item.id)&&
    row.payload.thread_id===src.id&&row.payload.turn_id===turn&&item.status==='completed'&&
    typeof cmd==='string'&&cmd&&p.input.trim()===`text(await tools.exec_command({cmd:${JSON.stringify(cmd)}}))`&&
    Number.isInteger(data?.exit_code)&&data.exit_code===item.exit_code&&
    typeof data.output==='string'&&data.output===item.aggregated_output,
    '自动续跑中的脚本与命令卡片不匹配，未写入。');
  return row;
}

function mediaDigest(item){
  const data=[];
  if(item.type==='ImageGeneration'||item.type==='imageGeneration')data.push(item.result);
  for(const block of item.content??item.result?.content??[]){
    if(block.type==='image')data.push(block.data??block.url??block.image_url);
  }
  return data.map(value=>sha(value.replace(/^data:image\/[\w.+-]+;base64,/i,'')));
}

// Only an exact, contiguous injection can be supplemented. Never rewrite its
// response items or allow unrelated rows between the receipt and the suffix.
async function injectedRange(file,offset,end,record){
  const n=end-offset;
  check(Number.isSafeInteger(offset)&&offset>0&&Number.isSafeInteger(n)&&n>0&&n<=8*1024*1024,
    '上下文不在主对话末尾或范围过大，无法补全。');
  const h=await open(file.path,'r');
  try{
    const b=Buffer.alloc(n);
    const {bytesRead}=await h.read(b,0,n,offset);
    check(bytesRead===n&&b.at(-1)===10,'原上下文不完整。');
    const rows=b.toString('utf8').trimEnd().split('\n').map(JSON.parse);
    const marker=rows[0].payload?.internal_chat_message_metadata_passthrough?.turn_id;
    check(rows.length===record.count&&/^auto-compact-\d+$/.test(marker)&&
      rows.every((row,i)=>row.type==='response_item'&&row.ordinal===rows[0].ordinal+i&&
        row.payload.internal_chat_message_metadata_passthrough?.turn_id===marker)&&
      signature(rows.map(r=>r.payload))===record.digest,'主对话尾部不是原批次的完整上下文，无法补全。');
    return rows;
  }finally{await h.close();}
}

// A crash can leave an old start with no end. Accept only an exact match of
// every boundary, with a subsequent start and a definitively closed last turn.
function matchBoundaries({boundaries=[]},rows,measure=false,verifyImported){
  let i=0;
  for(const [index,r] of rows.entries()){
    const start=boundaries[i++];
    // Codex can project a previously merged turn with both byte offsets NULL.
    // Only a closed source turn with an independently verified projection
    // qualifies. Never substitute for a partial or contradictory offset.
    const missing=measure&&verifyImported&&r.rollout_byte_offset===null&&r.rollout_end_byte_offset===null;
    if(start?.id!==r.turn_id||start.status!=='start'||start.ordinal!==r.rollout_ordinal||
      measure&&!missing&&start.byte!==r.rollout_byte_offset)return false;
    if(!missing&&r.status==='inProgress'&&r.rollout_end_ordinal===null&&index<rows.length-1&&
      (!measure||r.rollout_end_byte_offset===null))continue;
    const end=boundaries[i++];
    if(!['completed','failed','interrupted'].includes(r.status)||end?.id!==r.turn_id||
      end.status!==r.status||end.ordinal!==r.rollout_end_ordinal||measure&&!missing&&end.byte!==r.rollout_end_byte_offset)return false;
    if(missing)verifyImported(r.turn_id);
  }
  return i===boundaries.length;
}

function localTarget(dst){
  const root=dst.chain[0],meta=root.meta??dst.meta;
  check(!dst.compressed&&!meta.history_base&&!meta.forked_from_id&&
    !dst.chain.some(s=>s.meta?.forked_from_id||s.meta?.source?.subagent),
    '主对话继承了其他会话的历史，无法离线合并。');
  if(dst.chain.length===1){
    check(dst.rolloutId===dst.id,'无法核实主对话的起始片段。');
    return;
  }
  check(root.file.rolloutId===dst.id&&meta.firstOrdinal===0&&dst.chain.at(-1).file.path===dst.path&&
    dst.chain.every(({file,meta},i)=>{
      if(file.id!==dst.id||meta.id!==dst.id||meta.history_mode!=='paginated')return false;
      if(!i)return true;
      const prev=dst.chain[i-1];
      return meta.history_base?.thread_id===prev.file.rolloutId&&meta.firstOrdinal===prev.cut.end_ordinal_exclusive&&
        meta.firstOrdinal>prev.meta.firstOrdinal;
    }),'主对话历史片段的归属或连接位置不一致，无法离线合并。');
}

// Bind each retained prefix to its own physical index. The next edit can
// discard a whole turn and reuse its ordinal, including in a compressed file.
function segmentIndex(db,t,state,source=false){
  const label=source?'来源会话':'主对话';
  const turns=db.prepare(`SELECT turn_id,rollout_ordinal,rollout_end_ordinal,status,rollout_byte_offset,rollout_end_byte_offset
    FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal`);
  const projection=[];
  for(const segment of t.chain){
    const {file,cut,meta,retained}=segment;
    const cursor=state.get(file.rolloutId);
    const limit=cut?.end_ordinal_exclusive??cursor?.next_rollout_ordinal;
    // The native index uses decoded byte positions, not the .zst size.
    const bytes=cut?.end_byte_offset??(file.compressed?retained?.bytes:t.size);
    const all=turns.all(file.rolloutId);
    const rows=all.filter(r=>r.rollout_ordinal<limit);
    const omitted=all[rows.length];
    check(meta.history_mode==='paginated'&&file.id===t.id&&meta.id===t.id,
      `${label}历史片段的格式或归属不一致，无法离线合并。`);
    check(cursor&&Number.isSafeInteger(limit)&&limit>meta.firstOrdinal&&cursor.next_rollout_ordinal>=limit&&
      cursor.next_rollout_byte_offset>=bytes&&
      (cursor.next_rollout_ordinal===limit?cursor.next_rollout_byte_offset===bytes:!!cut&&cursor.next_rollout_byte_offset>bytes),
      `${label}片段（起始序号 ${meta.firstOrdinal}）的原生索引尚未同步，请先打开${label}。`);
    check(!omitted||cut&&omitted.rollout_ordinal===limit&&omitted.rollout_byte_offset===bytes,
      `${label}历史片段的截断位置与下一回合的字节位置不一致。`);
    if(!t.checkpoint){
      check(retained?.valid&&retained.bytes===bytes&&retained.next===limit,
        `${label}历史片段的字节位置或序号不连续，无法离线合并。`);
      const verifyImported=source?turn=>verifyFrameIndex(db,t,turn,file.rolloutId,true):null;
      check(matchBoundaries(segment,rows,true,verifyImported),`${label}片段（起始序号 ${meta.firstOrdinal}）的回合边界或状态与原生索引不一致。`);
    }
    projection.push({id:file.rolloutId,first:meta.firstOrdinal,limit,bytes,rows,cursor});
  }
  return projection;
}

function verifySegments(db,t,state){
  localTarget(t);
  const projection=segmentIndex(db,t,state);
  const indexed=projection.flatMap(part=>part.rows);
  const last=indexed.at(-1);
  t.projection=sha(JSON.stringify(projection));
  if(t.checkpoint){
    check(t.projection===t.checkpoint,'排队后主对话片段的原生索引有变化，请重新预览。');
    t.turns=new Set(indexed.map(r=>r.turn_id));
    t.turn=last?.turn_id;
    t.lastOrdinal=projection.at(-1).limit-1;
  }
  const ids=[...t.turns];
  check(last&&['completed','failed','interrupted'].includes(last.status)&&last.turn_id===t.turn&&
    ids.length===indexed.length&&indexed.every((r,i)=>r.turn_id===ids[i])&&
    t.lastOrdinal+1===projection.at(-1).limit,'主对话末轮或历史片段与原生索引不一致。');
  t.superseded=indexed.filter(r=>r.status==='inProgress').length;
}

// The history database is keyed by physical rollout, not logical thread.
// Only the prefix retained by the next edit is part of the visible history.
export async function verifyTimeline(home,src,dst,context,exceptions=[]){
  const {DatabaseSync}=await import('node:sqlite');
  const injected=context?await injectedRange(dst,context.offset,dst.size,context):null;
  let db;
  try{
    db=new DatabaseSync(join(home,'thread_history_1.sqlite'),{readOnly:true});
    db.exec('BEGIN');
    const turns=db.prepare(`SELECT turn_id,rollout_ordinal,rollout_end_ordinal,status FROM thread_turns
      WHERE thread_id=? AND rollout_ordinal<? ORDER BY rollout_ordinal`);
    const state=db.prepare(`SELECT next_rollout_byte_offset,next_rollout_ordinal
      FROM thread_history_projection_state WHERE thread_id=?`);
    for(const t of [src,dst]){
      if(t===dst&&t.chain.length>1&&!context){
        verifySegments(db,t,state);
        continue;
      }
      // Launch only: the confirmed plan binds the complete ordered index,
      // the source items and the destination SHA-256. The latter is checked
      // against the locked original, backup and candidate before Replace.
      if(t===dst&&t.checkpoint){
        const indexed=turns.all(t.rolloutId,Number.MAX_SAFE_INTEGER);
        const cursor=state.get(t.rolloutId);
        const last=indexed.at(-1);
        t.projection=sha(JSON.stringify([indexed,cursor]));
        check(t.projection===t.checkpoint&&cursor?.next_rollout_byte_offset===t.size&&
          ['completed','failed','interrupted'].includes(last?.status),
          '排队后主对话原生索引有变化，未合并。请重新预览。');
        t.turns=new Set(indexed.map(r=>r.turn_id));
        t.turn=last.turn_id;
        t.lastOrdinal=cursor.next_rollout_ordinal-1;
        continue;
      }
      if(t===dst&&context){
        // An older revision may contain abandoned turns. We only append UI
        // events to the indexed leaf, directly after its last closed turn.
        const last=db.prepare(`SELECT turn_id,status,rollout_end_ordinal,rollout_end_byte_offset
          FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1`).get(t.rolloutId);
        const cursor=state.get(t.rolloutId);
        check(last?.turn_id===context.anchor&&['completed','failed','interrupted'].includes(last.status)&&
          last.rollout_end_byte_offset===context.offset&&last.rollout_end_ordinal+1===injected[0].ordinal&&
          cursor?.next_rollout_byte_offset===t.size&&cursor.next_rollout_ordinal===injected.at(-1).ordinal+1,
          '主对话末轮、上下文位置或原生索引已变化，无法补全。');
        dst.lastOrdinal=injected.at(-1).ordinal;
        dst.turns=new Set(t.chain.flatMap(({file})=>turns.all(file.rolloutId,Number.MAX_SAFE_INTEGER)).map(r=>r.turn_id));
        continue;
      }
      const parts=t===src&&(t.inferred||exceptions.length&&(t.chain.length>1||t.compressed))?
        segmentIndex(db,t,state,true):null;
      const indexed=t.chain.flatMap(({file,cut},i)=>{
        const limit=cut?.end_ordinal_exclusive??Number.MAX_SAFE_INTEGER;
        let rows=parts?parts[i].rows:turns.all(file.rolloutId,limit);
        if(t===src&&t.inferred)rows=rows.map((r,j,segment)=>{
          const f=t.frames.get(r.turn_id);
          if(!f?.interruptedBy)return r;
          const next=segment[j+1];
          check(r.status==='inProgress'&&r.rollout_end_ordinal===null&&r.rollout_end_byte_offset===null&&
            next?.turn_id===f.interruptedBy&&next.rollout_ordinal===f.end.ordinal&&
            next.rollout_end_ordinal!=null&&next.rollout_end_byte_offset!=null,
            '来源缺少结束标记，无法核对紧邻的自动续跑回合。');
          verifyFrameIndex(db,t,r.turn_id,file.rolloutId);
          verifyFrameIndex(db,t,next.turn_id,file.rolloutId);
          // Normalize only the in-memory view used below, not the source index.
          return {...r,status:'interrupted',rollout_end_ordinal:f.end.ordinal};
        });
        const closed=rows.every(r=>r.rollout_end_ordinal!=null&&r.rollout_end_ordinal<limit&&
          ['completed','failed','interrupted'].includes(r.status));
        check(closed||t===dst&&matchBoundaries(t.chain[0],rows),'原生回合尚未结束或截断位置不完整。');
        if(t===dst)t.superseded=rows.filter(r=>r.status==='inProgress').length;
        return parts?rows.map(r=>({...r,part:parts[i]})):rows;
      });
      const ids=[...t.turns];
      check(indexed.length===ids.length&&indexed.every((r,i)=>r.turn_id===ids[i]),
        '原生索引与当前历史链的回合不一致。请打开两边的会话后重新预览。');
      if(t===src){
        check(indexed.every(r=>{
          const f=src.frames.get(r.turn_id);
          return f?.start.ordinal===r.rollout_ordinal&&f.end&&!!f.end.payload.error===(r.status==='failed')&&
            (f.end.payload.type==='turn_aborted')===(r.status==='interrupted');
        }),'来源回合的边界或中断状态与原生索引不一致。');
        if(exceptions.length){
          const card=db.prepare(`SELECT turn_id,item_type,rollout_ordinal FROM thread_items WHERE thread_id=? AND item_id=?`);
          if(!parts){
            const cursor=state.get(src.rolloutId);
            check(cursor?.next_rollout_byte_offset===src.size&&cursor.next_rollout_ordinal===src.lastOrdinal+1,
              '来源特殊工具记录的索引未同步，请先打开来源会话。');
          }
          const byTurn=new Map(indexed.map(r=>[r.turn_id,r]));
          for(const {id,turn,ordinal,reason} of exceptions){
            const row=byTurn.get(turn);
            check(row&&row.rollout_end_ordinal===src.frames.get(turn)?.end.ordinal,
              '来源特殊工具所在回合的结束位置与索引不一致。');
            // An edit can reuse the ordinal of a discarded turn. Look up
            // exceptions in the physical file that owns this retained turn.
            const rollout=row.part?.id??src.rolloutId;
            if(reason==='resume'){
              verifyFrameIndex(db,src,turn,rollout);
              continue;
            }
            const rows=card.all(rollout,id);
            const match=rows[0];
            check(ordinal==null?!rows.length:rows.length===1&&match.turn_id===turn&&
              (!row.part||ordinal>=row.part.first&&ordinal<row.part.limit)&&
              match.item_type==='commandExecution'&&match.rollout_ordinal===ordinal,
              '来源工具卡片与原生索引不一致，未写入。');
          }
        }
      }else{
        const cursor=state.get(t.rolloutId);
        check(cursor?.next_rollout_byte_offset===t.size&&cursor.next_rollout_ordinal===t.lastOrdinal+1,
          '主对话原生索引尚未同步，请先打开主对话。');
        if(indexed.length)t.projection=sha(JSON.stringify([indexed,cursor]));
      }
    }
  }catch(e){
    if(e.code?.startsWith('ERR_SQLITE'))throw Error('无法读取原生时间线索引，请先在 Codex 打开两边的会话。');
    throw e;
  }finally{db?.close();}
}

// Only the visible turn envelope and approved Responses items are transplanted.
// Never copy the source's instructions, permissions, cwd settings or reasoning.
export function nativeBatch({src,dst,tail,items,prior,missing,unpaired,media,context}) {
  check(process.platform==='win32','原生合并目前仅支持 Windows。');
  check(src.meta.history_mode==='paginated'&&dst.meta.history_mode==='paginated','原生合并只支持新版分页历史。');
  localTarget(dst);
  check(dst.size<=maxTarget,`主对话 ${Math.ceil(dst.size/1048576)} MiB，超过离线合并上限 1024 MiB。`);
  check(Number.isSafeInteger(dst.lastOrdinal)&&dst.lastOrdinal>=0,'主对话末尾序号无效，请先在 Codex 中打开主对话。');
  check(!missing&&!unpaired&&items.length===tail.length,'图片或工具记录不完整，原生合并已暂停。');
  check(tail.length&&(!prior||prior.turn!==tail[0].turn),'不能从一个回合中间开始原生合并。');
  const resultById=new Map(items.filter(p=>p.type.endsWith('_output')).map(p=>[p.call_id,p]));
  // bundle() has already paired and namespaced calls. Use its exact payloads
  // for both the context and the timeline, but look up source cards by old ID.
  const groups=new Map();
  for(const [idx,m] of tail.entries()){
    if(!groups.has(m.turn))groups.set(m.turn,[]);
    groups.get(m.turn).push([m,items[idx]]);
  }
  const rows=[],turns=[],exceptions=[],parents=resumeParents(src.frames),verifiedChain=new Set();
  const terminals=new Map(),returned=new Set();
  let internal=0,terminal=0,resumed=0,scripts=0,blocked=0,inferred=0;
  for(const [original,group] of groups){
    const f=src.frames.get(original);
    const label=`来源第 ${turns.length+1} 个待合回回合`;
    check(original&&f?.start,original?`${label}缺少开始标记。`:'来源含未归属到原生回合的上下文，无法重建。');
    check(f.end,`${label}缺少结束标记，且无法核实后续自动续跑。`);
    if(f.interruptedBy){
      check(groups.has(f.interruptedBy)&&parents.get(f.interruptedBy)===original,
        `${label}缺少可一起合回的自动续跑回合。`);
      inferred++;
    }
    check(!f.injected,`${label}含单独追加的上下文，无法安全重建。`);
    check(!f.invalid,`${label}的开始、结束或工具卡片不一致，无法重建。`);
    const resume=!group.some(([m])=>m.role==='user');
    if(resume){
      check(parents.has(original),`${label}缺少用户消息，且无法核实为自动续跑。`);
      // Check the entire interrupted sequence, even retries having no
      // visible messages. Do not synthesize empty turns in the destination.
      for(let turn=original;turn&&!verifiedChain.has(turn);turn=parents.get(turn)){
        const step=src.frames.get(turn);
        if(!groups.has(turn)){
          const alreadyMerged=dst.turns.has(idFor(['native',dst.id,src.id,turn]));
          check(alreadyMerged||parents.has(turn)&&!step.times.length&&!step.cards.size,
            '自动续跑缺少对应的原生起始回合，未写入。');
        }
        verifiedChain.add(turn);
        exceptions.push({turn,reason:'resume'});
      }
      resumed++;
    }else{
      check(f.start.payload.turn_attribution?.turn_trigger!=='resume_interrupted_task',
        `${label}的续跑标记与用户消息冲突，无法重建。`);
      terminals.clear();
      returned.clear();
    }
    const tid=idFor(['native',dst.id,src.id,original]);
    check(!dst.turns.has(tid),'该回合已在主对话中，禁止重复写入。');
    const frame={id:tid,items:[],status:f.end.payload.type==='turn_aborted'?'interrupted':f.end.payload.error?'failed':'completed'};
    turns.push(frame);
    const timeline=[];
    const push=(type,payload,clock)=>{
      check(Number.isSafeInteger(clock?.ordinal)&&Number.isFinite(Date.parse(clock.timestamp)),'回合缺少有效的时间或序号。');
      timeline.push({timestamp:clock.timestamp,ordinal:clock.ordinal,type,payload});
    };
    const envelope=row=>{
      const p=row.payload;
      check(p.turn_id===original&&Number.isFinite(Date.parse(row.timestamp)),'回合编号或时间无效。');
      push('event_msg',{...trimFields(p,['type','started_at','completed_at','duration_ms','reason',
        'time_to_first_token_ms','model_context_window','collaboration_mode_kind']),turn_id:tid,root_turn_id:tid,
        ...(resume&&p.type==='task_started'?{turn_attribution:{turn_id:tid,root_turn_id:tid,
          turn_trigger:'resume_interrupted_task',parent_turn_id:null,initiating_agent_path:null}}:{}),
        ...(p.type==='task_complete'?p.error?
          {last_agent_message:null,error:{message:'来源回合执行失败。',codex_error_info:'other'}}:
          {last_agent_message:group.findLast(([m])=>m.role==='assistant')?.[0].text??null}:{})},row);
    };
    const completed=(item,clock)=>{
      const t=clock?.payload??clock??{};
      push('event_msg',{type:'item_completed',thread_id:dst.id,turn_id:tid,item,
        ...trimFields(t,['started_at_ms','completed_at_ms'])},clock);
    };
    envelope(f.start);
    let textIndex=0;
    const emitted=new Set();
    for(const [index,[m,p]] of group.entries()){
      check(p,'来源工具记录格式无效。');
      const uid=idFor([tid,index]);
      // Most rollouts use the tool call_id for the native card id, but some
      // Responses records keep a distinct response-item id on the card.
      // Accept either identity only when the frame captured that exact card.
      let clock=p.type==='message'?f.times[textIndex++]:
        f.cards.get(m.item.call_id)??f.cards.get(m.originalId);
      const user=p.role==='user';
      const id=p.id||(user?uid:p.role==='assistant'?`msg_${uid}`:`item_${uid}`);
      const response=()=>push('response_item',{...p,id,internal_chat_message_metadata_passthrough:{turn_id:tid}},
        m.tool?{ordinal:m.ordinal,timestamp:clock?.timestamp||f.start.timestamp}:clock);
      if(p.type==='message'){
        check(clock?.type===(user?'UserMessage':'AgentMessage'),
          `无法核对原生消息角色或顺序（回合 ${original}，条目 ${index+1}，预期 ${user?'UserMessage':'AgentMessage'}，实际 ${clock?.type??'缺失'}，序号 ${clock?.ordinal??'无'}）。`);
        const item=user?{type:'UserMessage',id,content:p.content.map(c=>c.type==='input_image'?
          {type:'image',image_url:c.image_url,...trimFields(c,['detail'])}:{type:'text',text:c.text,text_elements:[]})}:
          {type:'AgentMessage',id,content:[{type:'Text',text:m.text}],...trimFields(p,['phase'])};
        if(user)response();
        completed(item,clock);
        if(!user)response();
      }else{
        response();
        if(p.type.endsWith('_output')){
          if(p.type==='function_call_output')returned.add(p.call_id);
          continue;
        }
        if(!clock&&builtin(p,'write_stdin')){
          const parent=terminals.get(terminalSession(p));
          check(parent&&returned.has(parent.call),'无法为 write_stdin 核对原始命令卡片，未写入。');
          if(parent.turn!==original){
            check(resume&&parent.running&&parent.ordinal<f.start.ordinal,'无法核对自动续跑的 write_stdin 会话。');
            exceptions.push({turn:parent.turn,id:parent.id,ordinal:parent.ordinal,reason:'startup'});
          }
          terminal++;
          continue;
        }
        const result=resultById.get(p.call_id);
        if(clock&&p.type==='custom_tool_call'&&p.name==='apply_patch'&&
          (!m.originalNamespace||m.originalNamespace==='functions')&&typeof result?.output==='string'&&
          result.output.startsWith(invalidHunk))throw Error('补丁格式校验失败与原生工具卡片冲突，未写入。');
        if(blockedCommand(p,result)){
          const [out]=group.find(([,item])=>item===result)??[];
          check(out&&out.item.call_id===m.item.call_id&&f.start.ordinal<m.ordinal&&m.ordinal<out.ordinal&&out.ordinal<f.end.ordinal,
            '被策略拒绝的命令与原生回合边界不一致，未写入。');
          for(const id of new Set([m.item.call_id,m.originalId].filter(Boolean))){
            check(!clock&&!f.startedCommands?.has(id),'被策略拒绝的命令存在执行卡片，未写入。');
            exceptions.push({id,turn:original,reason:'blocked'});
          }
          blocked++;
          continue;
        }
        if(resume&&!clock&&p.type==='custom_tool_call'&&p.name==='exec'){
          const output=group.find(([,item])=>item.type==='custom_tool_call_output'&&item.call_id===p.call_id);
          clock=scriptActivity(src,original,f,m,p,result,output?.[0].ordinal);
          exceptions.push({turn:original,id:m.item.call_id,reason:'script'});
          if(!clock){scripts++;continue;}
        }
        if(!clock){
          const reason=absentActivity(m,p,result,frame,f,group);
          if(reason){
            exceptions.push({id:m.item.call_id,turn:original,reason});
            continue;
          }
        }
        const card=visibleTool(clock?.payload.item,p.call_id||id,p,result,m.ordinal);
        if(clock&&clock.ordinal>f.end.ordinal){
          check((original===src.turn||resume)&&clock.payload.thread_id===src.id&&builtin(p,'exec_command')&&
            card.type==='CommandExecution'&&!!runningSession(result)&&runningSession(result)===String(card.process_id),
            '回合结束后的命令卡片与原调用不一致。');
          exceptions.push({id:m.item.call_id,turn:original,ordinal:clock.ordinal,reason:'late'});
        }
        if(builtin(p,'exec_command')&&card?.type==='CommandExecution'&&card.source==='unified_exec_startup'){
          const pid=String(card.process_id);
          terminals.set(pid,terminals.has(pid)?null:{call:p.call_id,id:m.item.call_id,turn:original,
            running:runningSession(result)===pid,ordinal:clock.ordinal});
        }
        if(clock)check(!emitted.has(clock.payload.item.id),'同一原生工具卡片被重复引用。');
        if(card)completed(card,clock??{ordinal:m.ordinal,timestamp:f.start.timestamp});
        else internal++;
        if(clock)emitted.add(clock.payload.item.id);
      }
    }
    check(textIndex===f.times.length,
      `无法核对原生消息顺序（回合 ${original}，已匹配 ${textIndex}，原生记录 ${f.times.length}）。`);
    check(emitted.size===f.cards.size,'有工具卡片无法与调用逐条对应，原生合并已暂停。');
    envelope(f.end);
    // Parallel tools can finish in a different order than they were issued.
    timeline.sort((a,b)=>a.ordinal-b.ordinal);
    const last=timeline.findIndex(r=>r.payload.type===f.end.payload.type);
    check(timeline[0].payload.type==='task_started'&&last>0&&timeline.slice(last+1).every(r=>
      r.type==='event_msg'&&exceptions.some(e=>e.turn===original&&e.ordinal===r.ordinal)),
      '工具记录不在原回合内，未写入。');
    for(const row of timeline){
      const item=row.payload.item;
      if(item)frame.items.push([item.id,item.type[0].toLowerCase()+item.type.slice(1),mediaDigest(item)]);
      rows.push({...row,ordinal:dst.lastOrdinal+rows.length+1});
    }
  }
  check(signature(rows.filter(r=>r.type==='response_item').map(r=>r.payload))===signature(items),
    '原生回合与预览记录不一致，未写入。');
  const images=turns.flatMap(t=>t.items.flatMap(([, ,hashes])=>hashes)).sort();
  const expected=show(items).flatMap(m=>m.images||[]).map(url=>sha(url.slice(url.indexOf(',')+1))).sort();
  check(images.length===media&&images.every((hash,i)=>hash===expected[i]),'有图片无法还原到原生卡片，未写入。');
  const output=context?rows.filter(r=>r.type==='event_msg').map((r,i)=>({...r,ordinal:dst.lastOrdinal+i+1})):rows;
  check(Number.isSafeInteger(output.at(-1).ordinal+1),'主对话新增序号超出范围。');
  const suffix=Buffer.from(output.map(row=>JSON.stringify(row)+'\n').join(''));
  check(suffix.length<maxNativeBytes,`含卡片的原生数据共 ${(suffix.length/1048576).toFixed(2)} MiB，须小于 32 MiB。`);
  const native={turns,internal,...(terminal?{terminal}:{}),digest:sha(suffix),bytes:suffix.length};
  if(resumed)native.resumed=resumed;
  if(inferred)native.inferred=inferred;
  if(scripts)native.scripts=scripts;
  if(blocked)native.blocked=blocked;
  if(context)native.context={key:context.key,offset:context.offset};
  return {suffix,native,exceptions};
}

export async function nativeReceipt(file,r){
  const n=r.native;
  if(!n||n.bytes<=0||n.bytes>maxNativeBytes||r.rolloutId!==file.rolloutId)return null;
  const handle=await open(file.path,'r');
  try{
    const b=Buffer.alloc(n.bytes);
    const {bytesRead}=await handle.read(b,0,n.bytes,r.offset);
    if(bytesRead!==b.length||sha(b)!==n.digest)return null;
    if(n.context){
      if(!b.toString('utf8').trimEnd().split('\n').every(l=>JSON.parse(l).type==='event_msg'))return null;
      const rows=await injectedRange(file,n.context.offset,r.offset,r);
      return show(rows.map(row=>row.payload));
    }
    const items=b.toString('utf8').trimEnd().split('\n').map(JSON.parse)
      .filter(row=>row.type==='response_item').map(row=>row.payload);
    return items.length===r.count&&signature(items)===r.digest?show(items):null;
  }finally{await handle.close();}
}

export async function projected(home,r){
  const {DatabaseSync}=await import('node:sqlite');
  let db;
  try{
    db=new DatabaseSync(join(home,'thread_history_1.sqlite'),{readOnly:true});
    const state=db.prepare('SELECT status FROM thread_turns WHERE thread_id=? AND turn_id=?');
    const query=db.prepare('SELECT item_id,item_type,item_json FROM thread_items WHERE thread_id=? AND turn_id=? ORDER BY rollout_ordinal');
    const rollout=r.rolloutId||r.target;
    return r.native.turns.every(t=>{
      if(state.get(rollout,t.id)?.status!==t.status)return false;
      const entries=query.all(rollout,t.id);
      return entries.length===t.items.length&&entries.every((e,i)=>{
        const [id,type,hashes]=t.items[i];
        return e.item_id===id&&e.item_type===type&&
          JSON.stringify(mediaDigest(JSON.parse(e.item_json)))===JSON.stringify(hashes);
      });
    });
  }catch{return false;}finally{db?.close();}
}
