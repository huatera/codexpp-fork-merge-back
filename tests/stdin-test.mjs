import assert from 'node:assert/strict';
import {bundle,richTool} from '../backend/items.mjs';
import {capture,nativeBatch} from '../backend/native.mjs';

const t='2026-12-24T00:00:00Z';
const call=(call_id,name,args,namespace)=>({type:'function_call',call_id,name,arguments:JSON.stringify(args),namespace});
const out=(call_id,output='ok')=>({type:'function_call_output',call_id,output});
const exec=id=>call(id,'exec_command',{cmd:'test'});
const poll=(id,pid,chars='')=>call(id,'write_stdin',{session_id:pid,chars});
const card=(id,pid,source='unified_exec_startup')=>({type:'item_completed',
  item:{type:'CommandExecution',id,process_id:String(pid),source,cwd:'file:///C:/test',status:'completed'}});

function project(...turns){
  const meta={history_mode:'paginated'},frames=new Map(),tail=[];
  let ordinal=0;
  for(const [i,events] of turns.entries()){
    const turn='turn-'+i;
    const event=p=>capture(frames,turn,{timestamp:t,ordinal:++ordinal,type:'event_msg',payload:{...p,turn_id:turn}});
    event({type:'task_started'});
    event({type:'item_completed',item:{type:'UserMessage',id:'user-'+i}});
    tail.push({turn,role:'user',text:'hello'});
    for(const p of events){
      if(p.item)event(p);
      else tail.push({turn,ordinal:++ordinal,tool:p.type,item:richTool(p),index:tail.length});
    }
    event({type:'task_complete'});
  }
  return nativeBatch({src:{id:'s',meta,frames},dst:{id:'d',rolloutId:'d',meta,chain:[{}],size:0,lastOrdinal:9,turns:new Set()},
    tail,...bundle(tail,'s',true)});
}

const start=[exec('a'),out('a','Process running with session ID 123'),card('a',123)];
const interact=[poll('p',123),out('p')];
const test=(rows,pattern=/write_stdin/)=>assert.throws(()=>project(rows),pattern);
test(interact);
test([exec('a'),out('a'),...interact],/exec_command/);
test([...start,poll('p',124),out('p')]);
test([...start,poll('p',123)],/不完整/);
test([...start,call('p','write_stdin',{session_id:123},'mcp__other'),out('p')],/缺少/);
test([...start,call('p','another_tool',{session_id:123}),out('p')],/缺少/);
test([...start,call('p','write_stdin',{session_id:null}),out('p')]);
test([...start,{...poll('p',123),arguments:'{'},out('p')]);
test([...start,exec('b'),out('b'),card('b',123),...interact]);
test([exec('a'),...interact,out('a'),card('a',123)]);
test([exec('a'),out('a'),card('a',123,'unified_exec_interaction'),...interact]);
test([...start,...interact,card('orphan',123)],/逐条对应/);
assert.throws(()=>project(start,interact),/write_stdin/);

const dedicated=project([...start,poll('p',123,'input'),card('p',123,'unified_exec_interaction'),out('p')]);
assert.equal(dedicated.native.terminal,undefined);
assert.equal(dedicated.native.turns[0].items.length,3);
const parallel=[exec('a'),exec('b'),out('b'),out('a'),poll('p',123),poll('q',456),card('b',456),out('q','B'),
  out('p','A'),card('a',123),poll('r',123,'input'),out('r','C')];
const {native,suffix}=project(parallel);
assert.equal(native.terminal,3);
assert.equal(native.internal,0);
const rows=suffix.toString().trimEnd().split('\n').map(JSON.parse);
assert.deepEqual(rows.filter(r=>r.payload.item?.type==='CommandExecution').map(r=>r.payload.item.process_id),['456','123']);
const items=rows.filter(r=>r.type==='response_item').map(r=>r.payload);
const polls=items.filter(p=>p.name==='write_stdin');
assert.deepEqual(polls.map(p=>items.find(q=>q.type==='function_call_output'&&q.call_id===p.call_id).output),['A','B','C']);
assert.deepEqual(polls.map(p=>JSON.parse(p.arguments).chars),['','','input']);
assert.deepEqual(project(parallel).suffix,suffix);
console.log('PASS: 13 rejection cases, dedicated interaction card, parallel sessions, repeated poll, input, ordering and stable plan');
