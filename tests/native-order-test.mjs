import assert from 'node:assert/strict';
import {bundle} from '../backend/items.mjs';
import {capture,nativeBatch} from '../backend/native.mjs';

const turn='turn',timestamp='2026-12-25T00:00:00Z',frames=new Map(),tail=[];
let ordinal=0;
const event=(type,item)=>capture(frames,turn,{timestamp,ordinal:ordinal++,type:'event_msg',
  payload:{type,thread_id:'source',turn_id:turn,item}});
event('task_started');
event('item_completed',{type:'UserMessage',id:'user',content:[{type:'text',text:'question'}]});
tail.push({turn,role:'user',text:'question'});
event('item_completed',{type:'AgentMessage',id:'empty',content:[{type:'Text',text:''}]});
event('item_completed',{type:'AgentMessage',id:'answer',content:[{type:'Text',text:'answer'}]});
tail.push({turn,role:'assistant',text:'answer'});
event('task_complete');

const meta={history_mode:'paginated'};
const result=nativeBatch({src:{id:'source',meta,frames},dst:{id:'dest',rolloutId:'dest',meta,
  chain:[{}],size:0,lastOrdinal:9,turns:new Set()},tail,...bundle(tail,'source',true)});
const rows=result.suffix.toString().trimEnd().split('\n').map(JSON.parse);
assert.equal(result.native.turns.length,1);
assert.deepEqual(rows.filter(r=>r.type==='event_msg'&&r.payload.item?.type==='AgentMessage')
  .map(r=>r.payload.item.content[0].text),['answer']);
console.log('PASS: empty assistant cards do not shift visible message matching');
