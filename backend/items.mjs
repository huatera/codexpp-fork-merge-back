import {createHash} from 'node:crypto';

const calls={
  function_call:'function_call_output',
  custom_tool_call:'custom_tool_call_output',
  tool_search_call:'tool_search_output'
};
const single=['image_generation_call','web_search_call'];
export const toolTypes=new Set([...Object.keys(calls),...Object.values(calls),...single]);
const textTypes=['text','Text','input_text','output_text'];
const string=v=>typeof v==='string';
const digest=s=>createHash('sha256').update(s).digest('hex');
const ordered=(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?
  Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v;

// Never open a path or URL mentioned in a conversation. Only carry embedded
// raster images, including the copy Codex saved for a local_image input.
function raster(url) {
  if(!string(url))return;
  const match=/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.exec(url);
  if(!match)return;
  const raw=url.slice(match[0].length);
  if(!raw||/[^A-Za-z0-9+/=]/.test(raw)||!/^[A-Za-z0-9+/]+={0,2}$/.test(raw))return;
  const b=Buffer.from(raw.slice(0,24),'base64');
  const type=b.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'png':
    b.subarray(0,3).toString('hex')==='ffd8ff'?'jpeg':
    b.toString('ascii',0,3)==='GIF'?'gif':
    b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'?'webp':null;
  if(type && type===match[1].toLowerCase().replace('jpg','jpeg'))return url;
}
function generated(result) {
  if(!string(result))return;
  if(result.startsWith('data:'))return raster(result);
  const mime=result.startsWith('/9j/')?'jpeg':result.startsWith('UklG')?'webp':result.startsWith('R0lG')?'gif':'png';
  return raster(`data:image/${mime};base64,${result}`);
}
function image(c) {
  const url=raster(c.image_url??c.url??c.data_url);
  if(url)return {type:'input_image',image_url:url,...(c.detail?{detail:c.detail}:{})};
}
export const imageBlocks=blocks=>Array.isArray(blocks)?blocks.filter(c=>c.type==='input_image').map(image).filter(Boolean):[];
export const directUser=p=>[
  {type:'text',text:p.message||''},
  ...(p.images||[]).map(url=>string(url)?{type:'image',url}:url),
  ...(p.local_images||[]).map(()=>({type:'local_image'}))
];
function textItem(m,full) {
  const user=m.role==='user';
  const content=full&&m.content?.length?m.content:
    [{type:user?'input_text':'output_text',text:m.text}];
  return {type:'message',role:m.role,content,...(!user&&m.phase?{phase:m.phase}:{})};
}
export function attach(m,blocks,embedded=[]) {
  const inputs=blocks.filter(c=>['image','local_image','input_image','image_url'].includes(c.type));
  const content=[];
  let index=0;
  for(const c of blocks) {
    if(textTypes.includes(c.type)&&string(c.text))content.push({type:'input_text',text:c.text});
    else if(inputs.includes(c)) {
      const img=image(c)??(embedded.length===inputs.length?embedded[index]:null);
      if(img)content.push(img);
      index++;
    }
  }
  const count=content.filter(c=>c.type==='input_image').length;
  m.lost=inputs.length-count;
  if(count)m.content=content;
}

function output(v) {
  if(string(v))return v;
  if(!Array.isArray(v))return;
  const result=[];
  for(const b of v) {
    if(b.type==='input_text'&&string(b.text))result.push({type:'input_text',text:b.text});
    else if(b.type==='input_image'){
      const block=image(b);
      if(!block)return;
      result.push(block);
    }
    else return;
  }
  return result;
}
// Project only replayable fields. Transport IDs, encrypted provider state,
// hidden reasoning and original turn metadata never cross thread boundaries.
export function richTool(p) {
  const {type,call_id,name,namespace,action,arguments:args,input,execution,tools,status,result}=p;
  if(!single.includes(type)&&(!string(call_id)||!call_id))return;
  if(status==='in_progress'||status==='incomplete')return;
  switch(type) {
    case 'function_call':
      if(name&&string(args))return {type,call_id,name,...(namespace?{namespace}:{}),arguments:args};
      break;
    case 'custom_tool_call':
      if(name&&string(input))return {type,call_id,name,input};
      break;
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const data=output(p.output);
      if(data!==undefined)return {type,call_id,output:data};
      break;
    }
    case 'tool_search_call':
      if(args&&execution)return {type,call_id,status:status||'completed',execution,arguments:args};
      break;
    case 'tool_search_output':
      if(Array.isArray(tools)&&execution)return {type,call_id,status:status||'completed',execution,tools};
      break;
    case 'web_search_call':
      if(action)return {type,status:status||'completed',action};
      break;
    case 'image_generation_call':
      if(generated(result))return {type,status:status||'completed',result,...(p.revised_prompt?{revised_prompt:p.revised_prompt}:{})};
  }
}

export function signature(items) {
  return digest(JSON.stringify(items.map(p=>{
    if(p.type==='message')return {type:p.type,role:p.role,phase:p.phase||null,content:p.content.map(c=>
      textTypes.includes(c.type)?{type:c.type,text:c.text}:c)};
    return richTool(p)??null;
  }),ordered));
}

// Pair by call ID within a turn, preserving the interleaving of parallel calls.
// An incomplete pair (e.g. interrupted turn) is never injected as a live call.
export function bundle(entries,source,full) {
  const pairs=new Map(),paired=new Set(),items=[];
  let tools=0,media=0,missing=0,unpaired=0;
  for(const m of entries) {
    const p=m.item;
    if(!p?.call_id)continue;
    const key=JSON.stringify([source,m.turn,p.call_id]);
    if(!pairs.has(key))pairs.set(key,[]);
    pairs.get(key).push(m);
  }
  for(const group of pairs.values()){
    if(group.length!==2||calls[group[0].item.type]!==group[1].item.type)continue;
    group.forEach(m=>paired.add(m));
  }
  for(const m of entries) {
    if(!m.tool){
      missing+=m.lost||0;
      media+=imageBlocks(m.content).length;
      if(m.text.trim()||full&&m.content)items.push(textItem(m,full));
      continue;
    }
    const p=m.item;
    if(!p||(!single.includes(p.type)&&!paired.has(m))){unpaired++;continue;}
    if(calls[p.type]||single.includes(p.type))tools++;
    media+=p.type==='image_generation_call'?1:imageBlocks(p.output).length;
    if(!full)continue;
    const key=digest(JSON.stringify([source,m.turn,p.call_id??m.index])).slice(0,24);
    if(p.call_id)items.push({...p,call_id:'call_'+key});
    else if(p.type==='image_generation_call')items.push({...p,id:'ig_'+key});
    else items.push(p);
  }
  return {items,media,tools,missing,unpaired};
}

export function show(items) {
  const names=new Map();
  return items.map(p=>{
    const message=p.type==='message';
    const blocks=message?p.content:p.output;
    const images=imageBlocks(blocks).map(c=>c.image_url);
    if(p.type==='image_generation_call')images.push(generated(p.result));
    const text=Array.isArray(blocks)?blocks.filter(c=>textTypes.includes(c.type)).map(c=>c.text).join('\n'):
      blocks??p.arguments??p.input??p.action??p.tools??p.revised_prompt??'';
    const m={role:message?p.role:'tool',text:string(text)?text:JSON.stringify(text,null,2),phase:p.phase||null};
    if(images.length)m.images=images;
    if(!message){
      m.result=p.type.endsWith('_output');
      m.name=(p.name&&[p.namespace,p.name].filter(Boolean).join('.'))||names.get(p.call_id)||
        ({web_search_call:'网页搜索',image_generation_call:'生成图片',tool_search_call:'工具检索'})[p.type]||p.type;
      if(p.call_id){names.set(p.call_id,m.name);m.ref=p.call_id.slice(-6);}
    }
    return m;
  });
}
