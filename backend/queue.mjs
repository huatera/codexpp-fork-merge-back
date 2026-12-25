import {randomUUID,createHash} from 'node:crypto';
import {existsSync,readFileSync,statSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const legacy=[['running','running'],['request','scheduled'],['failure','failed']];
const changed='任务状态已改变，请刷新队列。';
const keyPattern=/^[0-9a-f]{64}$/;
const idPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const validKey=k=>typeof k==='string'&&keyPattern.test(k);
const validId=id=>typeof id==='string'&&idPattern.test(id);
const database=dir=>join(dir,'native-queue.sqlite');
const oldPath=(dir,name)=>join(dir,`native-${name}.json`);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function unpack({id,state,body,started}){
  try{
    const job=JSON.parse(body);
    if(validKey(job.key)&&validId(job.source)&&validId(job.target)&&job.source!==job.target)
      return {...job,id,state,started};
  }catch{}
  return {id,state:'failed',key:digest(id),error:'任务记录损坏，未执行。请核对合回记录和备份。'};
}
const list=db=>db.prepare(`SELECT * FROM jobs ORDER BY
  CASE state WHEN 'running' THEN 0 WHEN 'scheduled' THEN 1 ELSE 2 END, rowid`).all().map(unpack);

// Only the extension's own queue is writable. Never keep a transaction open
// during a preview, session RPC, backup or replacement.
function transaction(dir,fn){
  const db=new DatabaseSync(database(dir));
  try{
    db.exec(`PRAGMA busy_timeout=1500;
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL,
        body TEXT NOT NULL, started INTEGER); BEGIN IMMEDIATE`);
    const result=fn(db);
    db.exec('COMMIT');
    return result;
  }finally{db.close();}
}

// Import v1.6 markers once, including an interrupted swap. Commit first; a
// crash before unlink is harmless because the import ID is deterministic.
function migrate(dir){
  if(!legacy.some(([name])=>existsSync(oldPath(dir,name))))return;
  const paths=transaction(dir,db=>{
    const saved=[];
    for(const [name,state] of legacy){
      const path=oldPath(dir,name);
      if(!existsSync(path))continue;
      const body=readFileSync(path,'utf8');
      const id=`${name}-${digest(body)}`;
      db.prepare('INSERT OR IGNORE INTO jobs VALUES(?,?,?,?)')
        .run(id,state,body,state==='running'?Math.floor(statSync(path).mtimeMs):null);
      saved.push(path);
    }
    return saved;
  });
  for(const path of paths)try{unlinkSync(path);}catch(e){if(e.code!=='ENOENT')throw e;}
}

export function queued(dir){
  migrate(dir);
  if(!existsSync(database(dir)))return [];
  const db=new DatabaseSync(database(dir),{readOnly:true});
  try{
    db.exec('PRAGMA busy_timeout=1500');
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='jobs'").get())return [];
    return list(db);
  }finally{db.close();}
}

export function summary({id,state,key,source,target,time,error,restore,deferred}){
  return {id,state,key,source,target,time,error,restore:!!restore,deferred:!!deferred};
}
export function conflict(jobs,source,target){
  const other=jobs.find(j=>j.state!=='failed'&&
    (j.target===target||j.source===target||j.target===source||j.source===source));
  if(!other)return;
  return other.target===target?'该主对话已有原生任务，请先完成或取消。':
    '来源或主对话已用于另一项原生任务，请先完成或取消。';
}

export function enqueue(dir,job){
  migrate(dir);
  return transaction(dir,db=>{
    const jobs=list(db);
    const reason=conflict(jobs,job.source,job.target);
    if(reason)throw Error(reason);
    for(const id of [job.source,job.target]){
      if(existsSync(join(dir,`pending-${id}.json`)))throw Error('会话有未核对的写入，请先核对合回记录。');
    }
    for(const prior of jobs)if(prior.key===job.key&&prior.state==='failed')
      db.prepare('DELETE FROM jobs WHERE id=?').run(prior.id);
    const id=randomUUID();
    db.prepare("INSERT INTO jobs VALUES(?,'scheduled',?,NULL)").run(id,JSON.stringify(job));
    return {...summary({...job,id,state:'scheduled'}),position:jobs.filter(j=>j.state!=='failed').length+1};
  });
}

export function cancel(dir,{key,id,expectedState}){
  migrate(dir);
  return transaction(dir,db=>{
    const matches=list(db).filter(j=>j.key===key&&(id===undefined||j.id===id));
    const [job]=matches;
    if(!validKey(key)||matches.length!==1||job.state==='running'||expectedState&&job.state!==expectedState)
      throw Error(changed);
    db.prepare('DELETE FROM jobs WHERE id=?').run(job.id);
    return true;
  });
}

// A fresh request and a stale running marker have distinct paths. The latter
// can only be reconciled against a receipt, never put back through Replace.
export function claim(dir,id){
  return transaction(dir,db=>{
    const jobs=list(db),job=jobs.find(j=>j.id===id);
    const now=Date.now();
    if(!job||job.state==='failed')return;
    if(job.state==='running'&&now-job.started<60000)return;
    if(jobs.some(j=>j.state==='running'&&j.id!==id&&now>=j.started&&now-j.started<30000))return;
    db.prepare("UPDATE jobs SET state='running',started=? WHERE id=?").run(now,id);
    return {...job,started:now};
  });
}

export function finish(dir,job,error){
  transaction(dir,db=>{
    const where="WHERE id=? AND state='running' AND started=?";
    const result=error?db.prepare(`UPDATE jobs SET state='failed',body=?,started=NULL ${where}`)
      .run(JSON.stringify({...summary(job),time:Date.now(),error}),job.id,job.started):
      db.prepare(`DELETE FROM jobs ${where}`).run(job.id,job.started);
    if(result.changes!==1)throw Error(changed);
  });
}

export function defer(dir,ids,claimed){
  transaction(dir,db=>{
    const mark=db.prepare(`UPDATE jobs SET state='scheduled',started=NULL,
      body=json_set(body,'$.deferred',1) WHERE id=? AND state='scheduled'`);
    if(claimed)db.prepare(`UPDATE jobs SET state='scheduled',started=NULL
      WHERE id=? AND state='running' AND started=?`).run(claimed.id,claimed.started);
    for(const id of ids)mark.run(id);
  });
}
