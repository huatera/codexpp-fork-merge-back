import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import backend,{beforeLaunch} from '../backend/main.mjs';
import {sandbox} from './sandbox.mjs';

export function fixture(init=backend){
  const home=sandbox('custom'),dataDir=join(home,'fork-merge-back'),dir=join(home,'sessions');
  for(const path of [dataDir,dir,join(home,'thread-writer-locks')])mkdirSync(path);
  writeFileSync(join(home,'thread-writer-locks','.coordination.lock'),'');
  const db=new DatabaseSync(join(home,'state_5.sqlite')),hist=new DatabaseSync(join(home,'thread_history_1.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path,archived,title,name,updated_at,thread_source)');
  hist.exec(`CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,rollout_end_ordinal,status,rollout_byte_offset,rollout_end_byte_offset);
    CREATE TABLE thread_history_projection_state(thread_id PRIMARY KEY,next_rollout_byte_offset,next_rollout_ordinal);`);
  const path=id=>join(dir,`rollout-${id}.jsonl`),bytes=id=>readFileSync(path(id));
  const calls=[],row=(ordinal,type,payload)=>JSON.stringify({timestamp:'2026-12-25T00:00:00Z',type,ordinal,payload})+'\n';
  const cursor=id=>hist.prepare('SELECT next_rollout_ordinal n FROM thread_history_projection_state WHERE thread_id=?').get(id).n;
  function extend(id,items){
    const first=cursor(id);
    const text=items.map(([type,p],i)=>row(first+i,type,p)).join('');
    appendFileSync(path(id),text);
    hist.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset=?,next_rollout_ordinal=? WHERE thread_id=?')
      .run(statSync(path(id)).size,first+items.length,id);
  }
  function turn(id,text,turn_id=randomUUID()){
    const start=cursor(id),offset=statSync(path(id)).size;
    const ev=(type,item)=>['event_msg',{type,thread_id:id,turn_id,item}];
    extend(id,[ev('task_started'),ev('item_completed',{type:'UserMessage',id:randomUUID(),content:[{type:'text',text}]}),ev('task_complete')]);
    hist.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?,?,?)').run(id,turn_id,start,start+2,'completed',offset,statSync(path(id)).size);
    return turn_id;
  }
  function thread(title,text=title,meta={},firstTurn){
    const id=randomUUID();
    const header=row(0,'session_meta',{id,history_mode:'paginated',...meta});
    writeFileSync(path(id),header);
    db.prepare("INSERT INTO threads VALUES(?,?,0,?,NULL,1,'user')").run(id,path(id),title);
    hist.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,1)').run(id,Buffer.byteLength(header));
    turn(id,text,firstTurn);
    return id;
  }
  const api=init({dataDir,sessionQuery:{readTitle:id=>db.prepare('SELECT COALESCE(name,title) t FROM threads WHERE id=?').get(id)?.t},
    sessions:{append(id,items){
      calls.push(id);
      extend(id,items.map(p=>['response_item',{...p,internal_chat_message_metadata_passthrough:{turn_id:'auto-compact-1'}}]));
    }}});
  return {api,db,hist,dataDir,bytes,calls,thread,turn,launch:()=>beforeLaunch({codexHome:home,stateDir:dataDir}),
    close(){db.close();hist.close();}};
}
