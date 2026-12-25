codexPlus.extension({
  inject: ['sessionQuery'],
  apply(ctx) {
    const ID='fork-merge-back';
    const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    const parseId=value=>{
      const v=String(value||'').trim().replace(/^local:/i,'');
      const matches=[...v.matchAll(/codex:\/\/threads\/([a-f0-9-]*)/ig)];
      return uuid.test(v) ? v.toLowerCase() : matches.length===1 && uuid.test(matches[0][1]) ? matches[0][1].toLowerCase() : '';
    };
    const rowId=row=>row?.getAttribute('data-app-action-sidebar-thread-host-id')==='local'
      ? parseId(row.getAttribute('data-sidebar-archive-thread-id'))||parseId(row.getAttribute('data-app-action-sidebar-thread-id')) : '';
    const current=()=>rowId(document.querySelector('[data-app-action-sidebar-thread-active="true"]'));
    const short=id=>id.slice(0,8)+'…'+id.slice(-6);
    const date=t=>new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
    const call=async(method,params={})=>{
      let stop;
      const deadline=new Promise((_,reject)=>{
        stop=ctx.setTimeout(()=>reject(Error('拓展后台未响应。若已提交，请先核对排队状态和合回记录，勿重复提交。')),26000);
      });
      try{return await Promise.race([ctx.backend.call(method,params,{timeout:24000}),deadline]);}
      finally{stop();}
    };
    async function readTranscript(method,params,live){
      const result=await call(method,params);
      if(!result.transfer)return result;
      const {id,length,count}=result.transfer,parts=[];
      for(let offset=0;offset<length;){
        if(!live())throw Error('预览已关闭。');
        const part=await call('readChunk',{id,offset});
        if(part?.offset!==offset||typeof part.text!=='string'||!part.text.length||offset+part.text.length>length)
          throw Error('预览内容不完整，请重新打开。');
        parts.push(part.text);
        offset+=part.text.length;
      }
      const messages=JSON.parse(parts.join(''));
      if(!Array.isArray(messages)||messages.length!==count)throw Error('预览记录数不一致，请重新打开。');
      return {...result,messages};
    }
    const svg=paths=>`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
    // Lucide icons, bundled for offline use.
    const icons={
      // Lucide GitFork rotated so the two sources enter from the left.
      merge:svg('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="12" r="3"/><path d="M9 6h2c.6 0 1 .4 1 1v10c0 .6-.4 1-1 1H9M12 12h3"/>'),
      branch:svg('<path d="M15 6a9 9 0 0 0-9 9V3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/>'),
      back:svg('<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>'),
      right:svg('<path d="m9 18 6-6-6-6"/>'),
      list:svg('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
      cross:svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
      history:svg('<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>'),
      check:svg('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'),
      link:svg('<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>')
    };
    function node(tag,cls='',text) {
      const el=document.createElement(tag);
      el.dataset.codexPlusExt=ID;
      if(cls) el.className=cls;
      if(text!=null) el.textContent=text;
      return el;
    }
    function icon(key) {
      const el=node('span','fm-icon');
      el.innerHTML=icons[key];
      el.querySelectorAll('*').forEach(n=>n.dataset.codexPlusExt=ID);
      return el;
    }
    function button(text,action,cls='',glyph='') {
      const el=node('button',cls);
      el.type='button';
      if(glyph)el.append(icon(glyph));
      if(text)el.append(document.createTextNode(text));
      el.onclick=action;
      return el;
    }
    function tool(glyph,label,action,cls='fm-tool') {
      const el=button('',action,cls,glyph);
      el.title=label;
      el.setAttribute('aria-label',label);
      return el;
    }
    const dig=node('dialog','fm-dialog');
    dig.id='codex-plus-ext-fork-merge-back';
    dig.setAttribute('aria-labelledby','fm-dialog-title');
    const style=node('style');
    style.id='codex-plus-ext-fork-merge-back-style';
    style.textContent=`
      .fm-icon{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;pointer-events:none}
      .fm-launch,.fm-record,.fm-dialog{--fm-ink:var(--codex-plus-text,CanvasText);--fm-muted:color-mix(in srgb,var(--fm-ink) 62%,transparent);--fm-line:var(--codex-plus-border,color-mix(in srgb,var(--fm-ink) 15%,transparent));--fm-hover:color-mix(in srgb,var(--fm-ink) 7%,transparent);color:var(--fm-ink);letter-spacing:0;-webkit-app-region:no-drag;pointer-events:auto}
      .fm-launch,.fm-dialog button,.fm-record summary{display:inline-flex;gap:7px;align-items:center;justify-content:center;cursor:pointer;color:inherit;font:inherit;background:transparent;border:1px solid transparent;border-radius:6px;padding:6px 11px;line-height:1.45;min-width:0}
      .fm-launch,.fm-dialog .fm-tool{width:28px;height:28px;flex:0 0 28px;padding:0}
      .fm-launch svg{width:17px;height:17px}
      .fm-launch:hover,.fm-dialog button:hover,.fm-record summary:hover,.fm-dialog a:hover{background:var(--fm-hover)}
      .fm-launch:focus-visible,.fm-dialog :focus-visible,.fm-record :focus-visible{outline:2px solid #229e82;outline-offset:2px}
      .fm-dialog{position:fixed;inset:0;margin:auto;width:min(544px,calc(100vw - 32px));max-width:none;max-height:calc(100dvh - 48px);background:var(--codex-plus-bg-elevated,Canvas);border:1px solid var(--fm-line);border-radius:8px;box-shadow:0 18px 60px #0003;padding:0;font:13px/1.55 system-ui,sans-serif;overflow:auto;text-align:left}
      .fm-dialog[open]{display:flex;flex-direction:column}
      .fm-dialog::backdrop{background:rgb(0 0 0 / 38%)}
      .fm-dialog *,.fm-record *{box-sizing:border-box;letter-spacing:0}
      .fm-dialog :is(button,input,a){-webkit-app-region:no-drag}
      .fm-dialog button:disabled{opacity:.45;cursor:default}
      .fm-dialog .fm-primary{background:var(--fm-ink);color:var(--codex-plus-bg-elevated,Canvas);font-weight:600;padding:7px 14px}
      .fm-dialog .fm-primary:hover{opacity:.85}
      .fm-dialog .fm-outline{border-color:var(--fm-line)}
      .fm-head,.fm-foot,.fm-line,.fm-title,.fm-id,.fm-dialog .fm-row{display:flex;align-items:center;gap:9px;min-width:0}
      .fm-head{padding:16px 19px 14px;flex:none;border-bottom:1px solid var(--fm-line)}
      .fm-title{font-size:16px;font-weight:600;flex:1}
      .fm-title svg{width:19px;height:19px}
      .fm-dialog .fm-body{padding:18px 21px 20px;overflow-y:auto;overscroll-behavior:contain;min-height:76px;scrollbar-width:thin}
      .fm-foot{justify-content:flex-end;border-top:1px solid var(--fm-line);padding:12px 20px;flex-wrap:wrap}
      .fm-foot:empty{display:none}
      @media(max-width:440px){.fm-foot.fm-scheduled{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));flex:none}}
      .fm-dialog .fm-search{background:transparent;color:inherit;border:1px solid var(--fm-line);border-radius:6px;font:inherit;height:35px;padding:0 10px;min-width:0;flex:1;user-select:text}
      .fm-search::placeholder{color:var(--fm-muted)}
      .fm-dialog .fm-row{width:100%;padding:9px 7px;text-align:left;justify-content:flex-start;gap:11px}
      .fm-dialog .fm-truncate{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
      .fm-sub,.fm-id{font-size:12px;color:var(--fm-muted);overflow-wrap:anywhere}
      .fm-id{font-variant-numeric:tabular-nums;user-select:text;font-size:11px}
      .fm-dialog .fm-session{display:grid;grid-template-columns:67px minmax(0,1fr) auto;gap:10px;align-items:center;padding:6px 0}
      .fm-session a{display:inline-flex;align-items:center;color:var(--fm-muted);padding:5px;border-radius:5px}
      .fm-session .fm-actions{display:flex;align-items:center;gap:3px}
      .fm-dialog .fm-change{font-size:12px;padding:4px 8px;white-space:nowrap}
      .fm-dialog .fm-picker{max-height:min(380px,45dvh)}
      .fm-dialog .fm-restore{margin-top:7px;font-size:12px}
      .fm-session .fm-name{font-weight:550;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .fm-label{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--fm-muted);white-space:nowrap}
      .fm-summary{border-top:1px solid var(--fm-line);margin-top:12px;padding:14px 0 9px;font-size:13px;font-weight:600}
      .fm-list{max-height:min(290px,38dvh);overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;min-width:0}
      .fm-message{padding:8px 8px 8px 12px;border-left:2px solid var(--fm-line);margin-bottom:10px;white-space:pre-wrap;user-select:text;overflow-wrap:anywhere;line-height:1.65;font-size:13px}
      .fm-message.fm-user{border-color:#209e84}
      .fm-message.fm-activity{padding:2px 0 2px 10px;white-space:normal;border-color:var(--fm-line)}
      .fm-activity>details>summary{display:list-item;cursor:pointer;overflow-wrap:anywhere;padding:3px 0;list-style:revert;color:var(--fm-muted);font-size:12px}
      .fm-activity pre{font:12px/1.55 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:238px;overflow:auto;user-select:text;margin:6px 0}
      .fm-message .fm-photo{padding:0;display:block;margin-top:6px;max-width:100%;border:1px solid var(--fm-line);border-radius:5px;cursor:zoom-in;overflow:hidden;background:none}
      .fm-photo img{display:block;max-width:100%;width:auto;max-height:160px;object-fit:contain}
      .fm-photo[aria-expanded=true]{cursor:zoom-out}
      .fm-photo[aria-expanded=true] img{max-height:none;width:100%}
      .fm-dialog .fm-option{display:flex;align-items:flex-start;gap:7px;cursor:pointer;margin-top:8px;font-size:12px;overflow-wrap:anywhere}
      .fm-option input{display:block;appearance:auto;flex:none;width:14px;height:14px;margin-top:2px;accent-color:#209e84}
      .fm-dialog .fm-version{margin-top:10px;font-size:12px;white-space:pre-line;line-height:1.55}
      .fm-dialog .fm-review{flex:1 1 100%;margin:0}
      .fm-dialog .fm-modes{display:grid;grid-template-columns:1fr 1fr;gap:3px;padding:3px;border-radius:7px;background:var(--fm-hover);margin-bottom:10px}
      .fm-dialog .fm-modes button{font-size:13px;padding:5px}
      .fm-dialog .fm-modes [aria-pressed=true]{background:var(--codex-plus-bg-elevated,Canvas);border-color:var(--fm-line);font-weight:600}
      .fm-dialog .fm-job{padding:12px 0;overflow-wrap:anywhere}
      .fm-dialog .fm-job+.fm-job{border-top:1px solid var(--fm-line)}
      .fm-job .fm-line{flex-wrap:wrap;margin-bottom:4px}
      .fm-job .fm-line button{padding:4px 9px;font-size:12px}
      .fm-job .fm-problem{margin-top:6px;font-size:12px}
      .fm-job .fm-session{padding:3px 0}
      .fm-dialog .fm-queue-link{margin-top:9px;border:1px solid var(--fm-line)}
      .fm-dialog .fm-queue-link .fm-icon:first-child{color:#209e84}
      .fm-dialog .fm-path{margin-top:6px;overflow-wrap:anywhere;user-select:text;font-size:12px}
      .fm-dialog .fm-compact{margin-top:8px;padding-top:8px}
      .fm-role{font-size:12px;font-weight:600;color:var(--fm-muted);margin-bottom:3px}
      .fm-dialog .fm-note{font-size:12px;color:var(--fm-muted);margin-top:12px;overflow-wrap:anywhere}
      .fm-dialog .fm-problem{padding:9px 11px;border-left:2px solid #df9634;background:color-mix(in srgb,#df9634 8%,transparent);overflow-wrap:anywhere;user-select:text}
      .fm-dialog .fm-good{display:flex;align-items:center;gap:7px;font-weight:600;margin-bottom:10px}
      .fm-good svg{color:#23a383}
      .fm-dialog .fm-space{flex:1}
      .fm-record{margin:8px 0;font:13px/1.55 system-ui,sans-serif}
      .fm-record summary{padding:5px 7px;color:var(--fm-muted);list-style:none;flex-wrap:wrap}
      .fm-record summary::-webkit-details-marker{display:none}
      .fm-record[open] summary .fm-icon:last-child{transform:rotate(90deg)}
      .fm-record .fm-list{margin:7px 0 12px 8px;max-height:420px}
      @media(max-width:420px){.fm-dialog .fm-body{padding:12px}.fm-head,.fm-foot{padding:10px 12px}.fm-dialog .fm-session{grid-template-columns:54px minmax(0,1fr) auto;gap:5px}.fm-id{font-size:10px}.fm-dialog .fm-row{gap:5px}}
    `;
    let epoch=0,working=false,disposed=false,entries=[],slot;
    const close=()=>{epoch++;dig.close();dig.replaceChildren();};
    dig.oncancel=e=>{e.preventDefault();close();};
    ctx.effect(()=>{
      document.head.append(style);
      document.body.append(dig);
      return ()=>{disposed=true;epoch++;dig.remove();style.remove();};
    });
    function frame(title,back,showHistory=false,showQueue=false) {
      const token=++epoch;
      const head=node('div','fm-head'),body=node('div','fm-body'),foot=node('div','fm-foot');
      if(back)head.append(tool('back','返回',back));
      const label=node('div','fm-title',title);
      label.id='fm-dialog-title';
      if(!back)label.prepend(icon('merge'));
      head.append(label);
      if(showQueue)head.append(tool('list','任务队列',queueScreen));
      if(showHistory)head.append(tool('history','合回记录',history));
      head.append(tool('cross','关闭',close));
      if(working)body.append(node('div','fm-sub','关闭窗口不会取消已提交的操作。'));
      dig.replaceChildren(head,body,foot);
      if(!dig.open)dig.showModal();
      return {body,foot,live:()=>!disposed && token===epoch && dig.open};
    }
    function transcript(messages) {
      const list=node('div','fm-list');
      function renderMessage(m) {
        const user=m.role==='user',activity=m.role==='tool';
        const text=node('div','fm-message'+(user?' fm-user':activity?' fm-activity':''));
        if(activity) {
          const d=node('details');
          const label=[m.result?'返回':'调用',m.name,m.ref].filter(Boolean).join(' · ');
          d.append(node('summary','',label));
          if(m.text)d.ontoggle=()=>{
            if(d.open&&d.childElementCount===1)d.append(node('pre','',m.text));
          };
          text.append(d);
        } else {
          text.append(node('div','fm-role',user?'你':m.phase==='commentary'?'Codex · 进度':'Codex'),document.createTextNode(m.text));
        }
        for(const url of m.images||[]){
          if(!/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(url))continue;
          const img=node('img');
          img.alt=activity?'工具返回图片':'会话图片';
          img.loading='lazy';
          img.src=url;
          const photo=button('',()=>size(photo.getAttribute('aria-expanded')!=='true'),'fm-photo');
          function size(on) {
            photo.setAttribute('aria-expanded',String(on));
            photo.title=on?'缩小图片':'放大图片';
          }
          size(false);
          photo.append(img);
          text.append(photo);
        }
        list.append(text);
      }
      let next=0;
      function more(){
        const end=Math.min(messages.length,next+40);
        while(next<end)renderMessage(messages[next++]);
        if(next<messages.length){
          const load=button(`查看更多（剩余 ${messages.length-next} 条）`,()=>{load.remove();more();},'fm-outline');
          list.append(load);
        }
      }
      more();
      return list;
    }
    const countLabel=r=>r.tools||r.media?`${r.count} 条记录`:`${r.count} 条文字`;
    function option(label,checked,onchange,cls=''){
      const wrap=node('label','fm-option '+cls);
      const box=node('input');
      box.type='checkbox';
      box.checked=checked;
      box.onchange=()=>onchange(box.checked);
      wrap.append(box,node('span','',label));
      return wrap;
    }
    function session(label,id,title,glyph,change) {
      const el=node('div','fm-session');
      const type=node('div','fm-label',label);
      type.prepend(icon(glyph));
      const info=node('div');
      const name=node('div','fm-name',title);
      name.title=title;
      info.append(name,node('div','fm-id',id));
      const link=node('a');
      link.href='codex://threads/'+id;
      link.title='打开'+label;
      link.setAttribute('aria-label',link.title);
      link.append(icon('link'));
      link.onclick=()=>close();
      const actions=node('div','fm-actions');
      if(change)actions.append(button('更换',change,'fm-outline fm-change'));
      actions.append(link);
      el.append(type,info,actions);
      return el;
    }
    const failure=(e)=>String(e?.message||e||'请求失败').replace(/^Error:\s*/,'')
      .split(/\s+at\s+(?:async\s+)?(?:[\w.$<>]+\s+\(|file:\/\/)/,1)[0].trim().slice(0,240);
    function errorScreen(err,retry,plan,pick) {
      const {body,foot}=frame('暂时无法合回',choose,false,true);
      body.append(node('div','fm-problem',failure(err)));
      if(plan)body.append(session('主对话',plan.target,plan.targetTitle,'merge'));
      foot.append(button('关闭',close));
      if(pick)foot.append(button('选择主对话',pick,'fm-outline'));
      foot.append(button('重新预览',retry,'fm-outline'));
    }
    function recordRow(title,subtitle,action,glyph='branch') {
      const row=button('',action,'fm-row',glyph);
      const main=node('div','fm-truncate');
      main.append(node('div','fm-truncate',title),node('div','fm-sub fm-truncate',subtitle));
      row.title=title;
      row.append(main,icon('right'));
      return row;
    }
    const nativeLabel=r=>r.verified?'原生索引已核对':'已写入，待核对原生索引';
    const queueNote='请在排队后 24 小时内完全退出 Codex 和相关 CLI，再从 Codex++ 启动。任务按顺序执行，启动时间不足时，剩余任务留到下次启动。';
    const jobType=job=>job.restore?'原生补全':'原生合并';
    async function cancelJob(job,back){
      if(working||disposed)return;
      working=true;
      const load=frame(job.state==='failed'?'正在清除提示':'正在取消排队');
      try{
        await call('cancelNative',{key:job.key,id:job.id,expectedState:job.state});
        working=false;
        if(load.live())back();
      }catch(e){
        working=false;
        if(load.live())errorScreen(e,queueScreen);
      }
    }
    function jobRow(job,number){
      const failed=job.state==='failed';
      const running=job.state==='running';
      const block=node('div','fm-job');
      const line=node('div','fm-line');
      const expired=job.state==='scheduled'&&Date.now()-job.time>=86400000;
      const state=failed?'未完成':running?'执行中':expired?'已过期':job.deferred?'等待下次启动':'排队中';
      line.append(node('strong','',`${failed?'':number+'. '}${jobType(job)} · ${state}`),
        node('span','fm-sub fm-space',job.time?date(job.time):''));
      if(!running){
        const btn=button(failed?'清除提示':'取消排队',()=>cancelJob(job,queueScreen),'fm-outline');
        btn.title=(failed?'仅清除此条提示':'取消此项排队')+(job.target?' · '+short(job.target):'');
        line.append(btn);
      }
      block.append(line);
      if(job.source&&job.target)block.append(session('来源',job.source,job.sourceTitle||short(job.source),'branch'),
        session('主对话',job.target,job.targetTitle||short(job.target),'merge'));
      if(failed)block.append(node('div','fm-problem',job.error||'请核对主对话和备份。'));
      if(running)block.append(node('div','fm-problem','若上次启动中断，请等一分钟后完全退出，再从 Codex++ 启动核对结果。'));
      if(expired)block.append(node('div','fm-problem','已超过 24 小时，不能执行。请取消后重新预览。'));
      return block;
    }
    function counts(jobs){
      const n=state=>jobs.filter(j=>j.state===state).length;
      return [['执行中',n('running')],['排队中',n('scheduled')],['未完成',n('failed')]]
        .filter(([,count])=>count).map(([label,count])=>`${label} ${count}`).join(' · ');
    }
    async function queueScreen(){
      if(working||disposed)return;
      const {body,foot,live}=frame('任务队列',choose);
      const status=node('div','fm-sub','正在读取任务…');
      body.append(status);
      foot.append(button('合回记录',history,'fm-outline','history'),button('继续添加',choose,'fm-primary'));
      try{
        const jobs=await call('nativeJobs');
        if(!live())return;
        status.textContent=jobs.length?counts(jobs):'暂无排队或未完成的任务。';
        if(jobs.some(j=>j.state==='scheduled'))body.append(node('div','fm-note',queueNote));
        jobs.forEach((job,i)=>body.append(jobRow(job,i+1)));
      }catch(e){if(live())status.replaceWith(node('div','fm-problem',failure(e)));}
    }
    function sourceTabs(custom){
      const modes=node('div','fm-modes');
      modes.setAttribute('role','group');
      modes.setAttribute('aria-label','选择来源');
      for(const [value,label] of [[false,'关联会话'],[true,'自由合并']]){
        const tab=button(label,()=>{if(custom!==value)value?picker():choose();});
        tab.setAttribute('aria-pressed',String(custom===value));
        modes.append(tab);
      }
      return modes;
    }
    function picker(source=null,back=null){
      if(working||disposed)return;
      const dest=!!source;
      const {body,live}=frame(dest?'选择主对话':'选择来源会话',back,!dest,!dest);
      if(dest){
        body.append(session('来源',source.id,source.title||short(source.id),'branch',()=>picker()));
        if(source.original)body.append(button('恢复原主对话 · '+short(source.original),
          ()=>preview(source.id,{target:source.original}),'fm-outline fm-restore','merge'));
      }else body.append(sourceTabs(true));
      const line=node('div','fm-line'),input=node('input','fm-search');
      input.placeholder=`搜索${dest?'主对话':'来源'}标题、ID 或粘贴会话链接`;
      input.setAttribute('aria-label',input.placeholder);
      input.autocomplete='off';
      const heading=node('div','fm-summary'),list=node('div','fm-list fm-picker');
      const active=current();
      let generation=0,stop;
      function select(s){
        if(!live()||!s.id||s.id===source?.id)return;
        if(dest)preview(source.id,{target:s.id});
        else picker(s,()=>picker());
      }
      let exact;
      const next=button(dest?'预览':'下一步',()=>select(exact),'fm-outline');
      line.append(input,next);
      body.append(line,heading,list);
      input.focus();
      function search(immediate=false){
        stop?.();
        const token=++generation;
        const id=parseId(input.value),query=id||input.value.trim();
        next.disabled=true;
        exact=null;
        list.replaceChildren();
        if(id===source?.id){heading.textContent='来源与主对话不能相同。';return;}
        if(!id&&/codex:\/\/threads\//i.test(query)){heading.textContent='请粘贴一个完整的会话链接。';return;}
        heading.textContent='正在查找会话…';
        async function page(offset=0){
          if(!live()||token!==generation)return;
          try{
            const {items,total}=await call('listLocal',{query,exclude:source?.id,offset});
            if(!live()||token!==generation)return;
            heading.textContent=`${query?'匹配会话':'本地会话'} · ${total}`;
            if(id&&items.length===1&&items[0].id===id){
              exact=items[0];
              next.disabled=false;
            }
            if(!total)list.append(node('div','fm-sub','没有匹配的会话。'));
            for(const s of items){
              const detail=[short(s.id),s.id===active?'当前会话':'',s.id===source?.original?'原主对话':'',
                s.updatedAt?date(s.updatedAt<1e11?s.updatedAt*1000:s.updatedAt):''].filter(Boolean).join(' · ');
              const row=recordRow(s.title,detail,()=>select(s),dest?'merge':'branch');
              row.title=`${s.title} · ${s.id}`;
              list.append(row);
            }
            const count=offset+items.length;
            if(items.length&&count<total){
              const more=button(`查看更多（剩余 ${total-count} 条）`,()=>{more.remove();page(count);},'fm-outline');
              list.append(more);
            }
          }catch(e){
            if(live()&&token===generation)heading.textContent=failure(e);
          }
        }
        if(immediate||id)page();else stop=ctx.setTimeout(()=>page(),140);
      }
      input.oninput=()=>search();
      input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing&&!next.disabled)next.click();};
      search(true);
    }
    async function choose() {
      if(disposed)return;
      if(working){ctx.toast('合回操作仍在处理，请稍后查看记录。');return;}
      const {body,live}=frame('合回主对话',null,true,true);
      const line=node('div','fm-line'),input=node('input','fm-search');
      input.placeholder='搜索标题或 ID，或粘贴新会话链接';
      input.setAttribute('aria-label',input.placeholder);
      input.autocomplete='off';
      const next=button('预览',()=>preview(parseId(input.value)),'fm-outline');
      next.disabled=true;
      line.append(input,next);
      const list=node('div','fm-list'),heading=node('div','fm-summary','关联会话');
      const note=node('div','fm-note');
      body.append(sourceTabs(false),line,heading,list,note);
      input.focus();
      let sessions=[],jobs=[];
      const active=current();
      function paint() {
        const term=input.value.trim().toLowerCase(),id=parseId(term);
        const matches=sessions.filter(s=>id?s.id===id||s.target===id:
          [s.title,s.targetTitle,s.id,s.target].join(' ').toLowerCase().includes(term));
        next.disabled=!id||(!matches.some(s=>s.id===id)&&matches.some(s=>s.target===id));
        heading.textContent=`${term?'匹配会话':'关联会话'} · ${matches.length}`;
        list.replaceChildren();
        for(const s of matches) {
          const queued=jobs.find(j=>j.source===s.id&&j.state!=='failed');
          const desc=[s.kind==='link'?'链接续聊':'Fork',queued?queued.state==='running'?'执行中':'已排队':'',s.review?'需核对版本':'',short(s.id),s.id===active?'当前会话':'',s.updatedAt?date(s.updatedAt<1e11?s.updatedAt*1000:s.updatedAt):''].filter(Boolean);
          const dest=s.target===active?'当前主对话':s.targetTitle;
          const row=recordRow(s.title,`合回：${dest}`,()=>preview(s.id),s.kind==='link'?'link':'branch');
          row.querySelector('.fm-truncate').append(node('div','fm-sub fm-truncate',desc.join(' · ')));
          row.title=`${s.title} → ${s.targetTitle} (${short(s.target)})`;
          list.append(row);
        }
        if(!matches.length)list.append(node('div','fm-sub',id?'可按来源会话 ID 直接预览。':term?'没有匹配的会话。':'没有找到首条消息引用了旧对话的会话或 Fork。'));
      }
      input.oninput=paint;
      input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing&&!next.disabled)next.click();};
      list.append(node('div','fm-sub','正在核对分支来源…'));
      try {
        const {items,unavailable,jobs:pending}=await call('branches');
        if(!live())return;
        jobs=pending||[];
        if(jobs.length){
          const entry=recordRow('任务队列',counts(jobs),queueScreen,'list');
          entry.classList.add('fm-queue-link');
          heading.before(entry);
        }
        const rank=s=>(s.target===active?4:s.id===active?2:0)+(s.kind==='link'?1:0);
        sessions=items.sort((a,b)=>rank(b)-rank(a));
        if(unavailable)note.textContent=`另有 ${unavailable} 条记录暂时无法核对。`;
        else note.remove();
        paint();
      } catch(e) { if(live())list.replaceChildren(node('div','fm-problem',failure(e))); }
    }
    async function preview(source,{target,full=true,asNative=false,restore=false,snapshot}={}) {
      if(working||disposed)return;
      const load=frame('合回主对话',choose);
      load.body.append(node('div','fm-sub','正在核对来源和主对话…'));
      try {
        const p=snapshot??await readTranscript('preview',{source,target,full,restore,allowChoice:true},load.live);
        if(!load.live())return;
        if(p.needsTarget)return picker({id:source,title:p.sourceTitle},choose);
        if(target&&target!==p.target)throw Error('主对话已改变，请重新选择。');
        target=p.target;
        if(!snapshot&&p.appendError&&p.native)asNative=true;
        if(asNative&&!p.native)throw Error(p.nativeError||'历史已改变，请重新预览。');
        if(restore&&!p.native?.restore)throw Error('未能核对原上下文，请重新预览。');
        const custom=p.kind==='custom',linked=p.kind==='link';
        const from={id:source,title:p.sourceTitle,original:p.original};
        const again=()=>preview(source,{target,full,asNative,restore,snapshot:p});
        const change=()=>picker(from,again);
        const {body,foot}=frame(restore?'补全原生回合':'预览合回',
          restore?()=>preview(source,{target}):custom?()=>picker(from,()=>picker()):choose,true);
        if(p.native&&!restore&&!p.blocked){
          const modes=node('div','fm-modes');
          modes.setAttribute('role','group');
          modes.setAttribute('aria-label','合回方式');
          for(const [value,label] of [[false,'上下文追加'],[true,'原生合并']]){
            const tab=button(label,()=>{if(value!==asNative)preview(source,{target,asNative:value,snapshot:p});});
            tab.setAttribute('aria-pressed',String(value===asNative));
            modes.append(tab);
          }
          body.append(modes);
        }
        body.append(session(custom?'来源':linked?'新会话':'分支',p.source,p.sourceTitle,linked?'link':'branch'),
          session('主对话',p.target,p.targetTitle,'merge',change));
        if(p.blocked){
          body.append(node('div','fm-problem fm-version',p.blocked));
          foot.append(button('返回列表',choose),button('查看队列',queueScreen,'fm-primary','list'));
          return;
        }
        if(linked)body.append(node('div','fm-note','链接续聊 · 目标来自新会话首条消息中的对话链接。'));
        if(custom)body.append(node('div','fm-note',p.relation==='fork'?
          '自定义主对话 · 仅合并分支新增内容，不复制父对话历史。':'自定义主对话 · 仅本次使用，不改变原有会话关系。'));
        const n=p.messages.length,v=p.revision;
        if(p.appendError)body.append(node('div',asNative?'fm-note':'fm-problem fm-version',p.appendError+
          (asNative?'已选择原生合并，内容未截断。':full&&(p.media||p.tools)?'可取消勾选工具和图片，仅预览文字。':'')));
        if(p.sideBoundary)body.append(node('div','fm-note',!n&&!p.merged&&!v?.turn?
          '这个分支只有系统分隔说明，没有新增对话。':'已跳过分支开头的系统分隔说明。'));
        if(v?.other){
          const lines=[`来源有其他版本。本次仅取索引链 ${v.ordinals.join(' → ')}。`,
            `末轮 ${v.turn?short(v.turn):'无法识别'}${v.interrupted?'（已中断）':''}：${v.lastUser||'无用户文字'}`];
          body.append(node('div','fm-problem fm-version',lines.join('\n')));
        }else if(v?.ordinals.length>1)body.append(node('div','fm-note',`历史链 ${v.ordinals.join(' → ')}`));
        if(asNative){
          if(restore)body.append(node('div','fm-note','原上下文保持不变。只补全原生消息和工具卡片，不重复追加，也不重跑工具。'));
          body.append(node('div','fm-note',`${p.native.turns} 个回合 · 工具 ${p.tools||0} 次 · 图片 ${p.media||0} 张`+
            (p.native.failed?`。其中 ${p.native.failed} 个回合保留失败状态`:'')+
            (p.native.internal?`。${p.native.internal} 次内部检索仅保留在上下文中`:'')+
            (p.native.terminal?`。${p.native.terminal} 次终端交互沿用原命令卡片，调用和返回保留在上下文中`:'')));
          if(p.native.contextOnly)body.append(node('div','fm-note','只合并新增回合。之前仅追加到上下文的记录不会转为原生回合。'));
          const notes=[];
          if(p.native.resumed)notes.push(`其中 ${p.native.resumed} 个回合为中断后自动续跑，不会新增用户消息。`);
          if(p.native.inferred)notes.push(`来源有 ${p.native.inferred} 个旧回合缺少结束标记，已核对紧随其后的自动续跑，将按中断合入。`);
          if(p.native.scripts)notes.push(`${p.native.scripts} 次脚本调用原本没有独立卡片，调用和返回仅保留在上下文中。`);
          if(p.native.blocked)notes.push(`${p.native.blocked} 次命令在启动前被策略拒绝。保留调用和拒绝结果，不生成执行卡片。`);
          if(p.native.patchFailures)notes.push(`${p.native.patchFailures} 次补丁校验失败，原会话没有生成文件修改卡片。保留调用和失败回执。`);
          if(p.native.targetSegments>1)notes.push(`主对话共 ${p.native.targetSegments} 个片段，仅备份并替换最后一段，旧片段保持原样。`);
          if(p.native.absent)notes.push(`失败回合中有 ${p.native.absent} 次调用原本没有完成卡片，仅保留调用和返回。`);
          if(p.native.late)notes.push(`保留 ${p.native.late} 张在回合结束后到达的命令卡片。`);
          if(p.native.superseded)notes.push(`主对话有 ${p.native.superseded} 个旧回合缺少结束标记，保持原样。已核对末轮结束。`);
          if(p.native.targetBytes>128*1024*1024){
            const mib=Math.ceil(p.native.targetBytes/1048576);
            notes.push(`主对话${p.native.targetSegments>1?'末段':''} ${mib} MiB，备份和临时文件合计约需 ${Math.ceil(mib*2/1024*10)/10} GiB 可用空间。`);
          }
          if(notes.length)body.append(node('div','fm-note',notes.join(' ')));
        }else if(p.media||p.tools)body.append(option(`包含工具调用和结果（${p.tools||0} 次）、图片（${p.media||0} 张）`,full,on=>preview(source,{target,full:on})));
        const rich=full&&(p.media||p.tools);
        const users=p.messages.filter(m=>m.role==='user').length;
        const assistant=p.messages.filter(m=>m.role==='assistant').length;
        const stats=[restore?`已核对原上下文 ${n} 条`:n?`新增 ${n} 条${rich?'记录':'文字'}`:p.canRestore?'没有新增内容':'没有待合回的内容',rich?`用户 ${users} 条 · Codex ${assistant} 条`:'',
          p.skipped?`共同历史 ${p.skipped} 条`:'',p.merged?`已合回 ${p.merged} 条`:''].filter(Boolean);
        body.append(node('div','fm-summary fm-compact',stats.join(' · ')));
        if(p.canRestore)body.append(node('div','fm-note','这批记录已追加到上下文，可核对能否补全原生回合。'));
        if(n)body.append(transcript(p.messages));
        if(p.missing||p.unpaired)body.append(node('div','fm-problem fm-version',`已排除：${p.missing} 张不可用图片，${p.unpaired} 条不完整或不支持的工具记录。`));
        if(p.legacy)body.append(node('div','fm-note','旧版已合回部分不补写工具和图片。'));
        if(asNative)body.append(node('div','fm-problem fm-version','实验性离线合并。下次通过 Codex++ 启动时先备份，再替换主对话历史文件。主对话备份及工具结果可能包含敏感信息。不会重跑工具。'));
        else if(n&&!p.appendError)body.append(node('div','fm-note',rich?'含工具参数和结果，可能包含敏感信息。仅追加至主对话上下文，不执行工具、不生成回复。':
          full?'将以上文字追加至主对话上下文，保留来源会话，不生成新回复。':'只合回文字。本批次跳过的工具和图片之后不会自动补写。'));
        if(p.nativeError)body.append(node('div','fm-note',`原生合并不可用：${p.nativeError}`));
        if(!asNative&&p.appendError){
          foot.append(button('关闭',close));
          if(p.native)foot.append(button('预览原生合并',()=>preview(source,{target,asNative:true,snapshot:p}),'fm-primary','merge'));
          return;
        }
        let reviewed=false;
        const confirm=button(restore?'安排原生补全':asNative?'安排原生合并':`确认合回 ${n} 条`,()=>asNative?enqueue(p,reviewed):commit(p,reviewed),'fm-primary','merge');
        if(n&&(v?.other||asNative||custom)){
          confirm.disabled=true;
          const label=custom?`${v?.other?'已核对末轮，':''}确认合并至 ${short(target)}${asNative?'，同意备份并替换主对话历史':''}`:
            asNative?(v?.other?'已核对上述末轮，同意备份并替换主对话历史':'已核对目标，同意备份并替换主对话历史'):'已与来源会话核对，保留上面显示的末轮';
          foot.append(option(label,false,on=>{
            reviewed=on;
            confirm.disabled=!on||!!v?.other&&!v.turn;
          },'fm-review'));
        }
        foot.append(button(n?'取消':'关闭',close));
        if(n)foot.append(confirm);
        else if(p.canRestore)foot.append(button('预览原生补全',()=>preview(source,{target,asNative:true,restore:true}),'fm-primary','merge'));
        else if(slot)refresh().catch(()=>{});
      } catch(e) {
        if(!load.live())return;
        errorScreen(e,()=>preview(source,{target,full}),null,()=>picker({id:source},choose));
        if(full&&failure(e).includes('单次'))dig.querySelector('.fm-foot').append(button('仅预览文字',()=>preview(source,{target,full:false}),'fm-outline'));
      }
    }
    async function enqueue(p,reviewed){
      if(!reviewed||working||disposed)return;
      working=true;
      const label=jobType(p.native);
      const load=frame('正在复核'+label);
      load.body.append(node('div','fm-sub','核对来源版本和主对话…'));
      try{
        const job=await call('scheduleNative',{source:p.source,target:p.target,key:p.native.key,restore:!!p.native.restore,
          confirmedTarget:p.kind==='custom'?p.target:undefined,
          confirmedTurn:p.revision?.other?p.revision.turn:null,acceptBackup:true});
        working=false;
        if(!load.live()){if(!disposed)ctx.toast(label+'已排队，可在任务队列中取消。');return;}
        const {body,foot}=frame(label+'已排队',choose);
        foot.classList.add('fm-scheduled');
        body.append(node('div','fm-good',`队列第 ${job.position} 项 · 尚未写入`),
          session('来源',p.source,p.sourceTitle,'branch'),session('主对话',p.target,p.targetTitle,'merge'),
          node('div','fm-note','请勿继续修改这两个会话。'+queueNote),
          node('div','fm-note','启动后打开主对话，再到「合回记录」核对原生索引。'));
        foot.append(button('取消排队',()=>cancelJob(job,choose)),button('查看队列',queueScreen,'fm-outline'),
          button('继续添加',choose,'fm-outline'),button('完成',close,'fm-primary'));
      }catch(e){
        working=false;
        if(load.live())errorScreen(e,()=>preview(p.source,{target:p.target,asNative:true,restore:!!p.native.restore}),p);
        else if(!disposed)ctx.toast(failure(e),{type:'error'});
      }
    }
    async function commit(p,reviewed) {
      if(working||disposed||p.kind==='custom'&&!reviewed)return;
      working=true;
      const load=frame('正在合回');
      load.body.append(node('div','fm-sub','正在核对主对话并逐条确认写入结果…'));
      try {
        const record=await call('commit',{source:p.source,target:p.target,key:p.key,full:p.full,
          confirmedTarget:p.kind==='custom'?p.target:undefined,confirmedTurn:p.revision?.other&&reviewed?p.revision.turn:null});
        working=false;
        if(disposed)return;
        entries=entries.filter(r=>r.key!==record.key).concat(record);
        slot?.refresh();
        if(!load.live()){ctx.toast('已合回主对话，可在合回记录中核对。');return;}
        const {body,foot}=frame('已合回主对话',null,true);
        const ok=node('div','fm-good',`已写入并核对 ${countLabel(record)}`);
        ok.prepend(icon('check'));
        body.append(ok,session('主对话',record.target,p.targetTitle,'merge'));
        foot.append(button('查看记录',()=>showRecord(record),'fm-outline'),button('完成',close,'fm-primary'));
      } catch(e) {
        working=false;
        if(load.live())errorScreen(e,()=>preview(p.source,{target:p.target,full:p.full}),p);
        else if(!disposed)ctx.toast(failure(e),{type:'error'});
      }
    }
    async function showRecord(r) {
      const {body,live}=frame('合回详情',history);
      body.append(session('来源',r.source,short(r.source),'branch'),session('主对话',r.target,short(r.target),'merge'),
        node('div','fm-summary',`${date(r.time)} · ${countLabel(r)}`));
      try {
        const item=await readTranscript('view',{key:r.key},live);
        if(!live())return;
        if(item.native)body.append(node('div','fm-note',`${nativeLabel(item)} · ${item.native} 个回合`+
          (item.verified?'':'。请打开主对话后再查看记录，暂勿重复合并。')),
          node('div','fm-path',`原文件备份：${item.backup}`));
        body.append(transcript(item.messages));
      } catch(e) { if(live())body.append(node('div','fm-problem',failure(e))); }
    }
    async function history() {
      const {body,live}=frame('合回记录',choose,false,true);
      try {
        await refresh();
        if(!live())return;
        if(!entries.length)body.append(node('div','fm-sub','暂无合回记录。'));
        for(const r of entries.slice().reverse()) {
          body.append(recordRow(`${short(r.source)} → ${short(r.target)}`,`${date(r.time)} · ${r.native?jobType(r)+' · '+nativeLabel(r):countLabel(r)}`,()=>showRecord(r),'merge'));
        }
      } catch(e) { if(live())body.append(node('div','fm-problem',failure(e))); }
    }
    function inlineRecord(r) {
      const details=node('details','fm-record');
      const summary=node('summary','',`已合回 · ${countLabel(r)} · ${date(r.time)}`);
      summary.prepend(icon('merge'));
      summary.append(icon('right'));
      details.append(summary);
      details.ontoggle=async ()=>{
        if(!details.open||details.childElementCount>1)return;
        const status=node('div','fm-sub','正在核对记录…');
        details.append(status);
        try {
          const {messages}=await readTranscript('view',{key:r.key},()=>details.isConnected);
          if(details.isConnected)status.replaceWith(transcript(messages));
        } catch(e) { status.textContent=failure(e); }
      };
      return details;
    }
    // Avoid adding a slot to every virtualized turn unless explicitly enabled.
    if(ctx.config?.inlineHistory===true)slot=ctx.registerSlot({slot:'turn.after',render({container,turnKey}) {
      if(!entries.length)return;
      const turn=container.closest('[data-turn-key]');
      if(!turn)return;
      const annotation=turn.querySelector('[data-response-annotation-conversation]');
      const target=annotation?.getAttribute('data-response-annotation-conversation')||current();
      const anchor=turn.querySelector('[data-content-search-turn-key]')?.getAttribute('data-content-search-turn-key')||
        annotation?.getAttribute('data-response-update-turn')||turnKey;
      for(const r of entries)if(!r.native&&r.target===target&&r.anchor===anchor)container.append(inlineRecord(r));
    }});
    ctx.registerNavEntry({label:'合并对话',icon:icons.merge,onActivate:choose});
    ctx.registerRowAction({label:'合回主对话',icon:icons.merge,surfaces:['sidebar','archived'],
      async onActivate({row,session_id,resolve,close:hide}) {
        const initial=rowId(row)||parseId(session_id);
        hide?.();
        try {
          const ref=initial||await resolve?.();
          const id=parseId(ref?.session_id||ref?.id||ref);
          if(id)preview(id);else choose();
        } catch { choose(); }
      }
    });
    let state=slot?'starting':'ready';
    function mark() {
      for(const el of document.querySelectorAll('.fm-launch[data-codex-plus-ext="fork-merge-back"]'))el.dataset.state=state;
    }
    ctx.registerSlot({slot:'titlebar',render({container}) {
      const launch=tool('merge','合回主对话',choose,'fm-launch');
      launch.dataset.state=state;
      container.append(launch);
    }});
    async function refresh() {
      const list=await call('index');
      if(disposed)return;
      entries=list;
      state='ready';
      mark();
      slot?.refresh();
    }
    if(slot)refresh().catch(()=>{if(!disposed){state='error';mark();}});
  }
});
