import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {fixture} from './custom-fixture.mjs';

const {api,db,hist,thread,bytes,launch,close}=fixture();
const target=thread('original'),source=thread('source'),before=bytes(target);
const path=db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(source).rollout_path;
const [attempt,retry,user,cmd,card,answer]=Array.from({length:6},()=>randomUUID());
hist.exec(`ALTER TABLE thread_turns ADD COLUMN first_user_item_id;
  ALTER TABLE thread_turns ADD COLUMN root_turn_id;
  CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,rollout_ordinal);`);

// Model a crash before turn_aborted was persisted, then a new client resuming
// the task. Leave the first index row open, exactly as it is on disk.
function seed({trigger='resume_interrupted_task',extraUser=false,parent=null,wrongRoot=false,
  noEnd=false,orphan=false,anonymous=false,backwards=false,started=false}={}){
  hist.prepare('DELETE FROM thread_turns WHERE thread_id=?').run(source);
  hist.exec('DELETE FROM thread_items');
  let text='',ordinal=0,turn_id=attempt,timestamp='2026-12-25T01:00:00Z';
  const row=(type,payload)=>{text+=JSON.stringify({type,payload,timestamp,ordinal:ordinal++})+'\n';};
  const event=(type,data)=>row('event_msg',{type,thread_id:source,turn_id,root_turn_id:turn_id,...data});
  const start=(turn_trigger,parent_turn_id=null)=>event('task_started',{turn_attribution:{
    turn_trigger,turn_id,root_turn_id:wrongRoot&&turn_id===retry?attempt:turn_id,parent_turn_id,initiating_agent_path:null}});
  const item=(type,id,extra)=>{
    hist.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?)').run(source,turn_id,id,type[0].toLowerCase()+type.slice(1),ordinal);
    event('item_completed',{item:{type,id,...extra}});
  };
  const insert=hist.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?,?,?,?)');
  row('session_meta',{id:source,history_mode:'paginated'});
  const offset=Buffer.byteLength(text);
  start('composer');
  if(!anonymous)item('UserMessage',user,{content:[{type:'text',text:'codex://threads/'+target}]});
  row('response_item',{type:'function_call',id:card,name:'exec_command',arguments:'{}',call_id:cmd});
  item('CommandExecution',card,{status:'completed',cwd:'file:///C:/test'});
  if(!orphan)row('response_item',{type:'function_call_output',call_id:cmd,output:'done'});
  if(started)event('item_started',{item:{type:'FileChange',id:randomUUID()}});
  insert.run(source,attempt,1,null,'inProgress',offset,null,anonymous?null:user,attempt);
  event('thread_settings_applied');
  const resume=ordinal,byte=Buffer.byteLength(text);
  turn_id=retry;
  timestamp=backwards?'2026-12-25T00:00:00Z':'2026-12-25T01:01:00Z';
  start(trigger,parent);
  if(extraUser)item('UserMessage','extra',{content:[{type:'text',text:'new user'}]});
  item('AgentMessage',answer,{content:[{type:'Text',text:'continued'}]});
  if(!noEnd)event('task_complete');
  insert.run(source,retry,resume,noEnd?null:ordinal-1,noEnd?'inProgress':'completed',byte,
    noEnd?null:Buffer.byteLength(text),extraUser?'extra':null,retry);
  writeFileSync(path,text);
  hist.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset=?,next_rollout_ordinal=? WHERE thread_id=?')
    .run(Buffer.byteLength(text),ordinal,source);
}

const preview=()=>api.preview({source,target});
seed();
const p=await preview();
assert(p.native,p.nativeError);
assert.deepEqual([p.native.turns,p.native.resumed,p.native.inferred,p.native.failed,p.tools],[2,1,1,0,1]);
const req={source,target,confirmedTarget:target,key:p.native.key,acceptBackup:true};
for(const options of [{trigger:'composer'},{extraUser:true},{parent:attempt},{wrongRoot:true},
  {anonymous:true},{backwards:true},{started:true},{orphan:true}]){
  seed(options);
  assert.match((await preview()).nativeError,/缺少结束标记|记录不完整/);
  await assert.rejects(api.scheduleNative(req),/缺少结束标记|记录不完整/);
}
seed({noEnd:true});
await assert.rejects(preview(),/仍在运行/);
await assert.rejects(api.scheduleNative(req),/仍在运行/);
for(const [table,change,turn] of [
  ['thread_turns',"status='completed'",attempt],['thread_turns','rollout_end_ordinal=5',attempt],
  ['thread_turns','rollout_end_byte_offset=5',attempt],['thread_turns','rollout_byte_offset=NULL',attempt],
  ['thread_turns','rollout_byte_offset=rollout_byte_offset+1',retry],['thread_turns','root_turn_id=NULL',retry],
  ['thread_turns','first_user_item_id=NULL',attempt],['thread_turns','rollout_end_ordinal=rollout_end_ordinal+1',retry],
  ['thread_items','rollout_ordinal=rollout_ordinal+1',attempt],['thread_items',"item_type='userMessage'",retry],
  ['thread_items',"item_id='wrong'",retry]
]){
  seed();
  hist.prepare(`UPDATE ${table} SET ${change} WHERE turn_id=?`).run(turn);
  assert.match((await preview()).nativeError,/原生索引|自动续跑|边界/);
  await assert.rejects(api.scheduleNative(req),/原生索引|自动续跑|边界/);
}
assert.deepEqual(await api.nativeJobs(),[]);
seed();
const job={...req,key:(await preview()).native.key};
const first=await api.scheduleNative(job);
hist.prepare('UPDATE thread_items SET rollout_ordinal=rollout_ordinal+1 WHERE item_id=?').run(card);
assert.equal(await launch(),false);
assert.match((await api.nativeJobs())[0].error,/自动续跑/);
assert(before.equals(bytes(target)));
await api.cancelNative(first);
hist.prepare('UPDATE thread_items SET rollout_ordinal=rollout_ordinal-1 WHERE item_id=?').run(card);
const original=bytes(source);
await api.scheduleNative(job);
assert(await launch());
assert(original.equals(bytes(source)));
assert(before.equals(readFileSync((await api.view(job)).backup)));
const rows=bytes(target).subarray(before.length).toString().trimEnd().split('\n').map(JSON.parse);
const events=rows.filter(x=>x.type==='event_msg').map(x=>x.payload);
assert.deepEqual(events.map(e=>e.type),['task_started','item_completed','item_completed','turn_aborted',
  'task_started','item_completed','task_complete']);
assert.equal(events[3].turn_id,events[0].turn_id);
assert.equal(events[3].reason,'interrupted');
assert(!('completed_at' in events[3])&&!('duration_ms' in events[3]));
assert.equal(events[4].turn_attribution.turn_trigger,'resume_interrupted_task');
assert.equal(events.filter(e=>e.item?.type==='UserMessage').length,1);
assert.equal((await preview()).messages.length,0);
close();
console.log('PASS: explicit crash resume, no false completion, rejected ambiguous history, stale index and active tail');
