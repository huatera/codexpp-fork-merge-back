import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync} from 'node:zlib';
import backend from '../backend/main.mjs';
import {bundle} from '../backend/items.mjs';
import {capture,nativeBatch} from '../backend/native.mjs';
import {sandbox} from './sandbox.mjs';

const home=sandbox('imported'),dir=join(home,'sessions'),dataDir=join(home,'fork-merge-back');
mkdirSync(dir);mkdirSync(dataDir);
const db=new DatabaseSync(join(home,'state_5.sqlite'));
db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,archived INTEGER)');
const history=new DatabaseSync(join(home,'thread_history_1.sqlite'));
history.exec(`CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,rollout_end_ordinal,status,
  rollout_byte_offset,rollout_end_byte_offset,first_user_item_id,root_turn_id);
  CREATE TABLE thread_history_projection_state(thread_id PRIMARY KEY,next_rollout_byte_offset,next_rollout_ordinal);
  CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,rollout_ordinal);`);
const [target,source,nested,attempt,retry]=Array.from({length:5},()=>randomUUID());
const timestamp='2026-12-25T00:00:00Z',meta={history_mode:'paginated'};

// Use the actual writer's envelopes, item IDs and attribution for the two
// turns a previous merge added. The receiving index has no per-turn offsets.
function priorMerge(lastOrdinal){
  const frames=new Map(),tail=[];
  let ordinal=0;
  const event=(turn,type,data={})=>capture(frames,turn,{type:'event_msg',ordinal:++ordinal,timestamp,
    payload:{type,thread_id:nested,turn_id:turn,...data}});
  const message=(turn,role,text)=>{
    event(turn,'item_completed',{item:{id:randomUUID(),type:role==='user'?'UserMessage':'AgentMessage'}});
    tail.push({turn,role,text});
  };
  event(attempt,'task_started');
  message(attempt,'user','prior question');
  tail.push({turn:attempt,ordinal:++ordinal,tool:true,item:{type:'function_call',name:'exec_command',arguments:'{}',call_id:'test'}});
  event(attempt,'item_completed',{item:{type:'CommandExecution',id:'test',cwd:'file:///C:/fixture',status:'completed'}});
  tail.push({turn:attempt,ordinal:++ordinal,tool:true,item:{type:'function_call_output',call_id:'test',output:'ok'}});
  event(attempt,'task_complete',{error:{message:'failed'}});
  event(retry,'task_started',{root_turn_id:retry,turn_attribution:{turn_id:retry,root_turn_id:retry,turn_trigger:'resume_interrupted_task'}});
  message(retry,'assistant','recovered');
  event(retry,'task_complete');
  const {suffix}=nativeBatch({src:{id:nested,meta,frames},dst:{id:source,rolloutId:source,meta,
    chain:[{}],size:0,lastOrdinal,turns:new Set()},tail,...bundle(tail,nested,true)});
  return suffix.toString().trimEnd().split('\n').map(JSON.parse);
}

function seed(id){
  const path=join(dir,`rollout-${id}.jsonl${id===source?'.zst':''}`);
  const turn_id=randomUUID(),item={type:'UserMessage',id:randomUUID(),content:[{type:'text',
    text:id===source?'linked codex://threads/'+target:'original'}]};
  const evt=(type,extra)=>({type:'event_msg',payload:{type,thread_id:id,turn_id,...extra}});
  const rows=[{type:'session_meta',payload:{...meta,id}},evt('task_started',{root_turn_id:turn_id}),
    evt('item_completed',{item}),evt('task_complete')].map((r,ordinal)=>({...r,ordinal,timestamp}));
  if(id===source)rows.push(...priorMerge(rows.length-1));
  let text='',start,byte,first;
  const turns=[];
  for(const row of rows){
    const {payload:p,ordinal}=row;
    if(p.type==='task_started'){
      start=ordinal;byte=Buffer.byteLength(text);first=null;
      turns.push(p.turn_id);
    }
    text+=JSON.stringify(row)+'\n';
    if(p.type==='item_completed'){
      if(p.item.type==='UserMessage')first=p.item.id;
      history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?)').run(id,p.turn_id,p.item.id,
        p.item.type[0].toLowerCase()+p.item.type.slice(1),ordinal);
    }
    if(p.type==='task_complete'){
      const local=turn_id===p.turn_id;
      history.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?,?,?,?)').run(id,p.turn_id,start,ordinal,
        p.error?'failed':'completed',local?byte:null,local?Buffer.byteLength(text):null,first,local||!first?p.turn_id:null);
    }
  }
  writeFileSync(path,id===source?zstdCompressSync(text):text);
  db.prepare('INSERT INTO threads VALUES(?,?,0)').run(id,path);
  history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(id,Buffer.byteLength(text),rows.length);
  return turns;
}
seed(target);
const [local,imported,resumed]=seed(source);
const api=backend({dataDir,sessionQuery:{readTitle:async()=>''}});
const preview=()=>api.preview({source});
const p=await preview();
assert(p.native,p.nativeError);
assert.deepEqual([p.native.turns,p.native.failed,p.native.resumed,p.tools],[3,1,1,1]);
assert.deepEqual(p.messages.filter(m=>m.role!=='tool').map(m=>m.text),['linked codex://threads/'+target,'prior question','recovered']);
const request={source,target,key:p.native.key,acceptBackup:true};
history.exec(`CREATE TEMP TABLE original_turns AS SELECT * FROM thread_turns;
  CREATE TEMP TABLE original_items AS SELECT * FROM thread_items;`);
async function reject(sql,turn,reason=/缺少字节位置/){
  // The backend opens an independent read-only connection for each check.
  try{
    assert.equal(history.prepare(sql).run(turn).changes,1);
    assert.match((await preview()).nativeError,reason,sql);
    await assert.rejects(api.scheduleNative(request),reason);
    assert.deepEqual(await api.nativeJobs(),[]);
  }finally{
    history.exec(`DELETE FROM thread_turns; INSERT INTO thread_turns SELECT * FROM original_turns;
      DELETE FROM thread_items; INSERT INTO thread_items SELECT * FROM original_items;`);
  }
}
for(const change of ['rollout_byte_offset=1','rollout_end_byte_offset=1','rollout_ordinal=rollout_ordinal+1',
  'rollout_end_ordinal=rollout_end_ordinal-1',"status='completed'","status='inProgress'"]){
  await reject(`UPDATE thread_turns SET ${change} WHERE turn_id=?`,imported,/边界/);
}
await reject('UPDATE thread_turns SET rollout_byte_offset=NULL,rollout_end_byte_offset=NULL WHERE turn_id=?',local);
await reject('UPDATE thread_turns SET first_user_item_id=NULL WHERE turn_id=?',imported);
await reject('UPDATE thread_turns SET root_turn_id=NULL WHERE turn_id=?',resumed);
for(const change of ["item_id='wrong'","item_type='agentMessage'","thread_id='elsewhere'",'rollout_ordinal=rollout_ordinal+1']){
  await reject(`UPDATE thread_items SET ${change} WHERE turn_id=? AND item_type='commandExecution'`,imported);
}
await reject("INSERT INTO thread_items SELECT thread_id,turn_id,'extra','reasoning',rollout_ordinal FROM thread_items WHERE turn_id=?",resumed);
assert.equal((await preview()).native.key,p.native.key);
await api.cancelNative(await api.scheduleNative(request));
history.close();db.close();
console.log('PASS: prior native merge with null offsets, failed turn, command and resumed answer; rejected 14 inconsistent projections');
