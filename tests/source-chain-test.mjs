import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync,zstdDecompressSync} from 'node:zlib';
import backend from '../backend/main.mjs';
import {sandbox} from './sandbox.mjs';

const home=sandbox('source-chain'),dataDir=join(home,'fork-merge-back'),dir=join(home,'sessions');
mkdirSync(dataDir);mkdirSync(dir);
const db=new DatabaseSync(join(home,'state_5.sqlite'));
db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,archived INTEGER)');
const history=new DatabaseSync(join(home,'thread_history_1.sqlite'));
history.exec(`CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,rollout_end_ordinal,status,
  rollout_byte_offset,rollout_end_byte_offset,first_user_item_id,root_turn_id);
  CREATE TABLE thread_history_projection_state(thread_id PRIMARY KEY,next_rollout_byte_offset,next_rollout_ordinal);
  CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,rollout_ordinal);`);
const [target,source,mid,leaf]=Array.from({length:4},()=>randomUUID());
const api=backend({dataDir,sessionQuery:{readTitle:async()=>''},sessions:{append(){throw Error('unexpected write');}}});
const preview=()=>api.preview({source});
const timestamp='2026-12-25T00:00:00Z';
function segment(id,base,compressed=false){
  const owner=id===target?target:source;
  const path=join(dir,`rollout-${owner}${owner===id?'':'_'+id}.jsonl${compressed?'.zst':''}`);
  let text='',ordinal=base?.end_ordinal_exclusive??0;
  const position=()=>Buffer.byteLength(text);
  const row=(type,payload)=>{text+=JSON.stringify({timestamp,type,payload,ordinal:ordinal++})+'\n';};
  row('session_meta',{id:owner,history_mode:'paginated',history_base:base});
  function turn(message,run=()=>{},failed=false){
    const turn_id=randomUUID(),start=ordinal,byte=position();
    const evt=(type,data)=>row('event_msg',{type,thread_id:owner,turn_id,...data});
    const item=value=>{
      history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?)').run(id,turn_id,value.id,
        value.type[0].toLowerCase()+value.type.slice(1),ordinal);
      evt('item_completed',{item:value});
    };
    const user=message?randomUUID():null;
    evt('task_started',{root_turn_id:turn_id,turn_attribution:{turn_id,root_turn_id:turn_id,
      turn_trigger:user?'composer':'resume_interrupted_task'}});
    if(user)item({type:'UserMessage',id:user,content:[{type:'text',text:message}]});
    run(payload=>row('response_item',payload),item);
    evt('task_complete',{error:failed?{message:'fixture'}:null});
    history.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?,?,?,?)').run(id,turn_id,start,ordinal-1,
      failed?'failed':'completed',byte,position(),user,turn_id);
    return turn_id;
  }
  function save(){
    writeFileSync(path,compressed?zstdCompressSync(text):text);
    history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(id,position(),ordinal);
    if(id===target||id===leaf)db.prepare('INSERT INTO threads VALUES(?,?,0)').run(owner,path);
  }
  return {path,turn,save,cut:()=>({thread_id:id,end_ordinal_exclusive:ordinal,end_byte_offset:position()})};
}
const dst=segment(target);
dst.turn('target');dst.save();
const first=segment(source,null,true);
const patch=first.turn('入口 codex://threads/'+target,emit=>{
  emit({type:'custom_tool_call',name:'apply_patch',call_id:'patch',input:'fixture'});
  emit({type:'custom_tool_call_output',call_id:'patch',output:'apply_patch verification failed: mismatch'});
},true);
const firstCut=first.cut();
const obsolete=first.turn('discarded');
first.save();
const middle=segment(mid,firstCut);
const start=middle.turn('start', (emit,item)=>{
  emit({type:'function_call',name:'exec_command',call_id:'cmd',arguments:'{}'});
  emit({type:'function_call_output',call_id:'cmd',output:'Wall time: 1 seconds\nProcess running with session ID 42\nOutput:\n'});
  item({type:'CommandExecution',id:'cmd',process_id:'42',source:'unified_exec_startup',status:'completed',cwd:'file:///C:/test'});
},true);
const next=middle.cut();
middle.turn('overwritten');middle.save();
const end=segment(leaf,next,true);
const retry=end.turn(null,(emit,item)=>{
  emit({type:'function_call',name:'write_stdin',call_id:'poll',arguments:'{"session_id":42}'});
  emit({type:'function_call_output',call_id:'poll',output:'done'});
  item({type:'AgentMessage',id:'answer',content:[{type:'Text',text:'ready'}]});
});
end.save();
const p=await preview();
assert(p.native,p.nativeError);
assert.deepEqual(p.revision.ordinals,[0,firstCut.end_ordinal_exclusive,next.end_ordinal_exclusive]);
assert.deepEqual([p.native.turns,p.native.failed,p.native.resumed,p.native.terminal,p.native.patchFailures],[3,2,1,1,1]);
assert.deepEqual(p.messages.filter(m=>m.role!=='tool').map(m=>m.text),['入口 codex://threads/'+target,'start','ready']);
const job={source,target,key:p.native.key,acceptBackup:true};
async function reject(sql,params,error){
  assert.equal(history.prepare(sql).run(...params).changes,1);
  assert.match((await preview()).nativeError,error);
  await assert.rejects(api.scheduleNative(job),error);
  assert.equal((await api.nativeJobs()).length,0);
}
const cursor='UPDATE thread_history_projection_state SET next_rollout_byte_offset=next_rollout_byte_offset+? WHERE thread_id=?';
for(const [id,delta] of [[source,firstCut.end_byte_offset-1-history.prepare(
  'SELECT next_rollout_byte_offset n FROM thread_history_projection_state WHERE thread_id=?').get(source).n],[leaf,1]]){
  await reject(cursor,[delta,id],/来源.*索引尚未同步/);
  history.prepare(cursor).run(-delta,id);
}
const move='UPDATE thread_turns SET rollout_byte_offset=rollout_byte_offset+? WHERE turn_id=?';
await reject(move,[1,obsolete],/截断位置/);
history.prepare(move).run(-1,obsolete);
await reject(move,[1,start],/来源.*边界/);
history.prepare(move).run(-1,start);
for(const turn of [start,retry]){
  await reject('UPDATE thread_turns SET root_turn_id=NULL WHERE turn_id=?',[turn],/自动续跑回合与来源/);
  history.prepare('UPDATE thread_turns SET root_turn_id=turn_id WHERE turn_id=?').run(turn);
}
await reject("UPDATE thread_items SET thread_id=? WHERE item_id='cmd'",[leaf],/自动续跑回合与来源|工具卡片/);
history.prepare("UPDATE thread_items SET thread_id=? WHERE item_id='cmd'").run(mid);
await reject("INSERT INTO thread_items VALUES(?,?,'patch','fileChange',3)",[source,patch],/工具卡片与原生索引/);
history.exec("DELETE FROM thread_items WHERE item_id='patch'");
assert.equal((await preview()).native.key,p.native.key);
await api.cancelNative(await api.scheduleNative(job));
const bytes=zstdDecompressSync(readFileSync(end.path));
writeFileSync(end.path,zstdCompressSync(bytes.subarray(0,-1)));
assert.match((await preview()).nativeError,/来源.*字节位置/);
history.close();db.close();
console.log('PASS: compressed source and leaf, edit cuts, preflight failure, resumed terminal across files, rejected stale cursors, bad boundaries, roots, cards and incomplete last line');
