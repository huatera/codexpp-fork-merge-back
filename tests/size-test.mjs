import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import backend from '../backend/main.mjs';
import {sandbox} from './sandbox.mjs';

const home=sandbox('size'),dataDir=join(home,'fork-merge-back');
mkdirSync(dataDir);
mkdirSync(join(home,'sessions'));
const db=new DatabaseSync(join(home,'state_5.sqlite'));
db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
const hist=new DatabaseSync(join(home,'thread_history_1.sqlite'));
hist.exec(`CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,rollout_end_ordinal,status);
  CREATE TABLE thread_history_projection_state(thread_id PRIMARY KEY,next_rollout_byte_offset,next_rollout_ordinal);`);
const file=id=>join(home,'sessions',`rollout-${id}.jsonl`);
const source=randomUUID(),target=randomUUID();
const put=(id,text)=>{
  const turn_id=randomUUID();
  const row=(ordinal,type,payload)=>JSON.stringify({ordinal,type,payload,timestamp:'2026-12-25T00:00:00Z'})+'\n';
  const raw=row(0,'session_meta',{id,history_mode:'paginated'})+
    row(1,'event_msg',{turn_id,type:'task_started'})+
    row(2,'event_msg',{turn_id,type:'item_completed',item:{type:'UserMessage',id:randomUUID(),content:[{type:'text',text}]}})+
    row(3,'event_msg',{turn_id,type:'task_complete'});
  writeFileSync(file(id),raw);
  db.prepare('INSERT OR REPLACE INTO threads VALUES(?,?,0)').run(id,file(id));
  hist.prepare('DELETE FROM thread_turns WHERE thread_id=?').run(id);
  hist.prepare("INSERT INTO thread_turns VALUES(?,?,1,3,'completed')").run(id,turn_id);
  hist.prepare('INSERT OR REPLACE INTO thread_history_projection_state VALUES(?,?,4)').run(id,Buffer.byteLength(raw));
};
put(target,'target');
const original=readFileSync(file(target));
let writes=0;
const api=backend({dataDir,sessionQuery:{readTitle:()=>''},sessions:{append(){writes++;}}});
const preview=()=>api.preview({source});
const read=(id,offset)=>Promise.resolve().then(()=>api.readChunk({id,offset}));
async function assemble({transfer:{id,length}}){
  let out='';
  await assert.rejects(read(id,1),/失效/);
  while(out.length<length){
    const s=JSON.stringify(await read(id,out.length));
    assert(Buffer.byteLength(s)<2*1024*1024);
    const {text,offset}=JSON.parse(s);
    assert.equal(offset,out.length);
    assert(text.length>0&&text.isWellFormed());
    out+=text;
  }
  await assert.rejects(read(id,0),/失效/);
  assert.equal(out.length,length);
  return JSON.parse(out);
}
for(const size of [3_499_999,3_500_000,4_410_000]){
  const prefix=`codex://threads/${target} `;
  const head=JSON.stringify([{role:'user',text:prefix,phase:null}]).indexOf(prefix)+prefix.length;
  const start=prefix+'a'.repeat(512*1024-head-1)+'\u{20000}中文\n"\\';
  const overhead=Buffer.byteLength(JSON.stringify([{type:'message',role:'user',content:[{type:'input_text',text:start}]}]));
  const text=start+'x'.repeat(size-overhead);
  put(source,text);
  const p=await preview();
  assert(p.native,p.nativeError);
  assert.equal(Boolean(p.appendError),size>=3_500_000);
  assert.deepEqual(await assemble(p),[{role:'user',text,phase:null}]);
  if(p.appendError)await assert.rejects(api.commit(p),/单次上下文追加/);
}
const stale=await preview(),one=await preview(),two=await preview();
await assert.rejects(read(stale.transfer.id,0),/失效/);
assert.deepEqual(await Promise.all([assemble(one),assemble(two)]).then(a=>a.map(m=>m.length)),[1,1]);
put(source,`codex://threads/${target} `+'x'.repeat(16*1024*1024));
const over=await preview();
assert(!over.native);
assert.match(over.nativeError,/32 MiB/);
assert(over.appendError);
assert.equal(writes,0);
assert(!existsSync(join(dataDir,`pending-${target}.json`)));
assert(original.equals(readFileSync(file(target))));
assert.deepEqual(await api.nativeJobs(),[]);
hist.close();db.close();
console.log('PASS: 3.5 MB boundary, one large message, Unicode, expired/out-of-order transfers, native suffix limit, no partial append');
