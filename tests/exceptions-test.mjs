import assert from 'node:assert/strict';
import {bundle,richTool} from '../backend/items.mjs';
import {capture,nativeBatch} from '../backend/native.mjs';

function plan({failed=true,patch=true,namespace,output,late=false,wrongTurn=false,wrongThread=false,wrongPid=false,missing=false,args='{}',
  input='fixture',started=false,after=false,interrupted=false}={}){
  const frames=new Map(),meta={history_mode:'paginated'},turn='turn',tail=[];
  let ordinal=0;
  function event(type,item,extra={}){
    capture(frames,turn,{timestamp:'2026-12-25T00:00:00Z',ordinal:ordinal++,type:'event_msg',
      payload:{type,thread_id:'source',turn_id:turn,item,...extra}});
  }
  function tool(p){
    tail.push({ordinal:ordinal++,originalNamespace:p.namespace,tool:p.type,item:richTool(p),turn,index:tail.length});
  }
  event('task_started');
  event('item_completed',{type:'UserMessage',id:'a'});
  tail.push({role:'user',text:'fixture',turn});
  const call_id='call_1';
  tool(patch?{call_id,namespace,type:'custom_tool_call',name:'apply_patch',input}:
    {call_id,namespace,type:'function_call',name:'exec_command',arguments:args});
  if(started)event('item_started',{id:call_id,type:'FileChange'});
  if(after)event('task_complete');
  if(!missing)tool({call_id,type:patch?'custom_tool_call_output':'function_call_output',output:output??(patch?
    'apply_patch verification failed: no match':
    'Chunk ID: 12ab\nWall time: 10.012 seconds\nProcess running with session ID 123\nOutput:\nfixture')});
  if(!after)event(interrupted?'turn_aborted':'task_complete',null,{error:failed?{message:'failed'}:null});
  if(late)event('item_completed',{type:'CommandExecution',source:'unified_exec_startup',status:'completed',
    id:call_id,process_id:wrongPid?'222':'123',cwd:'file:///C:/test'},
    {turn_id:wrongTurn?'else':turn,thread_id:wrongThread?'wrong':'source'});
  return nativeBatch({src:{id:'source',turn,meta,frames},dst:{id:'dest',rolloutId:'dest',meta,
    chain:[{}],size:900*1024*1024,lastOrdinal:4,turns:new Set()},tail,...bundle(tail,'source',true)});
}
assert.equal(plan().exceptions[0].reason,'patch');
assert.equal(plan({patch:false}).exceptions[0].reason,'process');
assert.equal(plan({patch:false,late:true}).exceptions[0].reason,'late');
for(const options of [{failed:false},{namespace:'mcp__custom'},{output:'success'},{missing:true},
  {patch:false,failed:false},{patch:false,namespace:'mcp__custom'},{patch:false,output:'Process exited with code 0'},
  {patch:false,output:'other text\nWall time: 10.012 seconds\nProcess running with session ID 123\nOutput:\n'},
  {patch:false,late:true,wrongTurn:true},{patch:false,late:true,wrongThread:true},{patch:false,late:true,wrongPid:true},
  {late:true}]){
  assert.throws(()=>plan(options),/原生|卡片|不完整/,JSON.stringify(options));
}
console.log('PASS: exact exceptions and 12 counterexamples');

const mismatch={
  failed:false,
  input:'*** Begin Patch\n*** Update File: src/example.js\n@@\n first\n-old\n+new\n last\n*** End Patch\n',
  output:'apply_patch verification failed: Failed to find expected lines in C:\\project\\src\\example.js:\nfirst\nold\nlast'
};
for(const options of [{},{namespace:'functions'},{interrupted:true},{output:mismatch.output.replaceAll('\n','\r\n')+'\r\n'}]){
  const {native,exceptions,suffix}=plan({...mismatch,...options});
  assert.equal(native.turns[0].status,options.interrupted?'interrupted':'completed');
  assert.deepEqual(exceptions.map(e=>e.reason),['patch']);
  const items=suffix.toString().trimEnd().split('\n').map(line=>JSON.parse(line).payload);
  const calls=items.filter(p=>p.name==='apply_patch'),outputs=items.filter(p=>p.type==='custom_tool_call_output');
  assert.equal(calls.length,1);
  assert.equal(outputs.length,1);
  assert.equal(calls[0].call_id,outputs[0].call_id);
  assert.equal(calls[0].input,mismatch.input);
  assert.equal(outputs[0].output,options.output??mismatch.output);
  assert(!items.some(p=>p.item?.type==='FileChange'));
}
const invalidPatches=[
  {input:'fixture'},{input:mismatch.input.replace('*** End Patch','')},
  {input:mismatch.input.replace('Update File','Add File')},
  {input:mismatch.input.replace('src/example','other/example')},
  {namespace:'mcp__other'},{started:true},{after:true},{missing:true},
  {output:mismatch.output.replace('old','new')},{output:mismatch.output.replace('first','wrong')},
  {output:mismatch.output.split('\n')[0]},{output:'Success. Updated the following files:\nM src/example.js'},
  {output:[{type:'input_text',text:mismatch.output}]},{output:'other text\n'+mismatch.output}
];
for(const change of invalidPatches)assert.throws(()=>plan({...mismatch,...change}),/原生|卡片|不完整/);
console.log(`PASS: patch preflight failure kept without a fake file card; ${invalidPatches.length} invalid cases rejected`);

const refusal=(word,why='blocked by policy')=>{
  const display='`"C:\\\\Test\\\\pwsh.exe" -NoProfile -Command '+word+'` rejected: '+why;
  return 'exec_command failed: CreateProcess { message: '+JSON.stringify('Rejected('+JSON.stringify(display)+')')+' }';
};
const blocked={patch:false,failed:false,output:refusal("'Write-Output test'"),args:JSON.stringify({cmd:'Write-Output test'})};
for(const failed of [false,true]){
  const {native,exceptions,suffix}=plan({...blocked,failed});
  assert.equal(native.turns[0].status,failed?'failed':'completed');
  assert.equal(native.blocked,1);
  assert.deepEqual(exceptions.map(e=>e.reason),['blocked']);
  const rows=suffix.toString().trimEnd().split('\n').map(JSON.parse);
  const calls=rows.filter(r=>r.payload.name==='exec_command');
  const out=rows.filter(r=>r.payload.type==='function_call_output');
  assert.equal(calls.length,1);
  assert.equal(out.length,1);
  assert.equal(calls[0].payload.call_id,out[0].payload.call_id);
  assert.equal(out[0].payload.output,blocked.output);
  assert(!rows.some(r=>r.payload.item?.type==='CommandExecution'));
}
const unsafe=[
  {args:'{}'},{args:'{'},{args:'{"cmd":"another"}'},{namespace:'mcp__other'},{missing:true},{late:true},
  {output:blocked.output.slice(0,-1)},{output:'blocked by policy'},{output:'Wall time: 1 seconds\nOutput:\n'+blocked.output},
  {output:refusal("'Write-Output test'",'not approved')},{output:refusal("'Write-Output test' extra")},
  {output:refusal("'Write-Output test")},{output:refusal("'Write-Output test'").replace('pwsh.exe','other.exe')},
  {output:[{type:'input_text',text:blocked.output}]},{output:'Process exited with code 0\nOutput:\nblocked by policy'}
];
for(const change of unsafe)assert.throws(()=>plan({...blocked,...change}),/原生|卡片|不完整/);
console.log(`PASS: completed and failed turns retain refusals; ${unsafe.length} invalid or ambiguous cases rejected`);
