import {createHash} from 'node:crypto';
import {constants,createReadStream} from 'node:fs';
import {copyFile,open,stat} from 'node:fs/promises';

const MiB=1024*1024;
export const maxTarget=1024*MiB;
const changed='会话有变化或末行不完整，请重新预览。';

// Include a possible extra byte in the read so growth cannot pass as the
// original file. Never hold the target, backup or replacement in memory.
export async function fileHash(path,size,newline=false){
  if(!Number.isSafeInteger(size)||size<=0||size>maxTarget+32*MiB)throw Error('历史文件大小无效。');
  const hash=createHash('sha256');
  let length=0,last;
  for await(const buf of createReadStream(path,{highWaterMark:512*1024,end:size})){
    length+=buf.length;
    if(length>size)throw Error(changed);
    last=buf.at(-1);
    hash.update(buf);
  }
  if(length!==size||newline&&last!==10)throw Error(changed);
  return hash.digest('hex');
}

// Both copies are verified against the plan under the writer lock, not
// trusted based on the copy operation or a pre-lock read.
export async function stageFile(path,dst,suffix){
  await copyFile(dst.path,path,constants.COPYFILE_EXCL);
  const handle=await open(path,'r+');
  try{
    if((await handle.stat()).size!==dst.size)throw Error(changed);
    if(suffix){
      const {bytesWritten}=await handle.write(suffix,0,suffix.length,dst.size);
      if(bytesWritten!==suffix.length)throw Error('临时文件写入不完整。');
    }
    await handle.sync();
  }finally{await handle.close();}
}

// The Windows helper holds all three files against writes while we compare.
// Hash the common prefix once, then include the exact planned suffix.
export async function verifyCopies({target,backup,staged,before},size,suffix){
  const handles=[];
  try{
    for(const path of [target,backup,staged])handles.push(await open(path,'r'));
    const buffers=handles.map(()=>Buffer.allocUnsafe(MiB));
    const hash=createHash('sha256');
    for(const [i,h] of handles.entries()){
      if((await h.stat()).size!==size+(i===2?suffix.length:0))throw Error(changed);
    }
    for(let pos=0;pos<size;pos+=MiB){
      const n=Math.min(size-pos,MiB);
      const reads=await Promise.all(handles.map((h,i)=>h.read(buffers[i],0,n,pos)));
      if(reads.some(r=>r.bytesRead!==n))throw Error(changed);
      const block=buffers[0].subarray(0,n);
      if(pos+n===size&&block.at(-1)!==10)throw Error(changed);
      if(!block.equals(buffers[1].subarray(0,n)))throw Error('备份与主对话不一致。');
      if(!block.equals(buffers[2].subarray(0,n)))throw Error('临时文件与主对话不一致。');
      hash.update(block);
    }
    if(hash.copy().digest('hex')!==before)throw Error(changed);
    for(let offset=0;offset<suffix.length;offset+=MiB){
      const part=suffix.subarray(offset,offset+MiB);
      const {bytesRead}=await handles[2].read(buffers[2],0,part.length,size+offset);
      if(bytesRead!==part.length||!part.equals(buffers[2].subarray(0,bytesRead)))throw Error('临时文件新增内容不一致。');
    }
    return {digest:hash.update(suffix).digest('hex'),candidate:await handles[2].stat({bigint:true})};
  }finally{await Promise.all(handles.map(h=>h.close()));}
}

// ReplaceFile moves the verified candidate into place. On a volume that
// cannot prove identity, fall back to the full post-swap digest. The receipt
// also re-reads and checks the complete suffix in both cases.
export async function checkReplacement(path,size,{digest,candidate}){
  if(size>128*MiB&&candidate.ino!==0n&&candidate.nlink===1n&&candidate.size===BigInt(size)){
    const current=await stat(path,{bigint:true});
    if(['dev','ino','size','nlink','mtimeNs'].every(k=>current[k]===candidate[k]))return true;
  }
  return await fileHash(path,size,true)===digest;
}
