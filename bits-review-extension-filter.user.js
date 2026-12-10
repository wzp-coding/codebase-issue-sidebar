// ==UserScript==
// @name         Bits Code Review · 文件扩展名批量筛选
// @namespace    github.com/wzp-coding/codebase-issue-sidebar
// @version      1.1.0
// @description  批量勾选文件扩展名，并在本机记住评审文件筛选：扩展名和展示选项按空间复用，路径按评审保存。
// @match        https://bits.bytedance.net/*
// @downloadURL  https://raw.githubusercontent.com/wzp-coding/codebase-issue-sidebar/master/bits-review-extension-filter.user.js
// @updateURL    https://raw.githubusercontent.com/wzp-coding/codebase-issue-sidebar/master/bits-review-extension-filter.user.js
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';
  const groupSel='.arco-checkbox-group', popupSel='.arco-dropdown', barSel='[data-bits-extension-tools]';
  const triggerSel='[class*="actionBarLeftFilter"] button';
  const norm=el=>(el?.textContent||'').trim().replace(/\s+/g,' ');
  const route=()=>location.pathname.match(/^\/devops\/([^/]+)\/develop\/detail\/([^/]+)\/change\/([^/]+)\/changes(?:\/|$)/);
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const prefix='bits-review-filters:v1:';
  const read=k=>{try{const v=JSON.parse(localStorage.getItem(k));return v && typeof v==='object' && !Array.isArray(v)?v:null;}catch{return null;}};
  const write=(k,v)=>{try{v===null?localStorage.removeItem(k):localStorage.setItem(k,JSON.stringify(v));return true;}catch{return false;}};
  const object=v=>v && typeof v==='object' && !Array.isArray(v)?v:{};
  const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
  const typeLabels=new Map([['展示删除的文件','deleted'],['展示已查看的文件','viewed'],['展示与我无关的文件','unrelated'],['Show deleted files','deleted'],['Show viewed files','viewed'],['Show unrelated files','unrelated']]);
  const pathHints=new Map([['src/**,lib/**','include'],['spec/**','exclude']]);
  function scope(){const r=route();return r && {space:prefix+'space:'+r[1],review:prefix+'review:'+r.slice(1,4).join('/')};}
  function identify(group){
    if(!group?.isConnected || !group.closest(popupSel))return null;
    const section=group.parentElement,header=section?.previousElementSibling;
    return header && [...header.children].some(el=>/^(?:按文件扩展名(?:过滤|筛选)|filter by file extensions?)$/i.test(norm(el)))?section:null;
  }
  function boxes(group){return [...group.querySelectorAll('input[type="checkbox"][value]')].filter(el=>el.closest(groupSel)===group && !el.disabled && el.getAttribute('aria-disabled')!=='true');}
  function fields(section){
    const controls=new Map();
    for(const el of section.querySelectorAll('input:not([type]),input[type=text]')){
      const key=pathHints.get(el.placeholder);if(key && !el.disabled && !el.readOnly)controls.set(key,el);
    }return controls;
  }
  function switches(section){
    const controls=new Map(),panel=section.parentElement;
    for(const el of panel.querySelectorAll('label input[type=checkbox]')){
      if(el.closest(groupSel)||el.disabled)continue;
      const key=typeLabels.get(norm(el.closest('label')));if(key)controls.set(key,el);
    }return controls;
  }
  function setText(el,value){
    if(el.value===value)return;
    // Dispatch the same input/change events used by the controlled text field.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);
    el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));
  }
  let session=null,ctx=null,frame=0,autoTried=false,autoButton=null,autoRequest=0,userEpoch=0;
  const same=(a,b)=>a?.review===b?.review;
  function stop(){if(ctx){ctx.cancel();ctx=null;}}
  function mount(group,section,keys){
    if(ctx?.section===section && ctx.bar.isConnected && same(keys,ctx.keys))return;
    stop();
    const panel=section.parentElement,bar=document.createElement('div'),status=document.createElement('span');
    const abort=new AbortController(), signal=abort.signal;
    const enabled=()=>!signal.aborted && bar.isConnected && same(scope(),keys);
    const live=()=>enabled() && [...section.children].find(n=>n.matches(groupSel) && identify(n)===section);
    const buttons=[];let busy=false, replay=false, generation=0;
    const on=(node,type,fn,capture=false)=>node.addEventListener(type,fn,{capture,signal});
    const setStatus=s=>{if(status.textContent!==s)status.textContent=s;};
    function lock(value){busy=value; buttons.forEach(b=>b.disabled=value);}
    function result(ok){setStatus(ok?'已记住':'本地存储不可用');}
    function saveExt(fallback){
      const g=live();if(!g)return;
      const prefs=read(keys.space)||{},states=new Map(Object.entries(object(prefs.ext)));
      for(const el of boxes(g))states.set(el.value,el.checked);
      prefs.ext=Object.fromEntries(states);
      if(typeof fallback==='boolean'){
        prefs.fallback=fallback;
        // Explicit select-all/none also supersedes old exceptions in other reviews.
        for(const k of Object.keys(prefs.ext))prefs.ext[k]=fallback;
      }return write(keys.space,prefs);
    }
    async function apply(map,resolve,ok){
      for(const [key,on] of map){if(!ok())return false;const el=resolve(key);
        if(el && el.checked!==on){replay=true;try{el.click();}finally{replay=false;} await pause(25);}
      }return ok();
    }
    const ext=v=>{const g=live();return g && boxes(g).find(x=>x.value===v);};
    function make(label,tip,fn){const b=document.createElement('button');b.type='button';b.textContent=label;b.title=tip;
      b.style.cssText='font:inherit;font-size:12px;line-height:20px;padding:0 6px;cursor:pointer;border-radius:4px;border:1px solid var(--color-border-2,#d5dbe3);background:var(--color-bg-2,#fff);color:var(--color-text-1,#1d2939)';
      on(b,'click',event=>{event.preventDefault();event.stopPropagation();if(enabled()&&!busy)void fn();});buttons.push(b);bar.append(b);}
    bar.dataset.bitsExtensionTools='';bar.setAttribute('role','group');bar.setAttribute('aria-label','扩展名批量选择与筛选记忆');
    bar.style.cssText='display:flex;align-items:center;flex-wrap:wrap;gap:4px;margin-bottom:-8px';status.setAttribute('role','status');status.style.cssText='font-size:11px;color:var(--color-text-3,#64748b)';
    for(const [mode,label,tip] of [['all','全选','勾选所有扩展名'],['invert','反选','逐项反转当前选择'],['none','清空','取消勾选所有扩展名']])make(label,tip,async()=>{
      const g=live();if(!g)return;const before=boxes(g),desired=new Map(before.map(el=>[el.value,mode==='invert'?!el.checked:mode==='all']));
      if(!desired.size || desired.size!==before.length){setStatus('无法识别扩展名');return;}
      const gen=++generation;lock(true);setStatus('处理中…');try{
        if(!await apply(desired,ext,()=>!!live()&&gen===generation))return;
        const complete=[...desired].every(([v,on])=>ext(v)?.checked===on);
        const saved=saveExt(complete && mode!=='invert'?mode==='all':undefined);
        setStatus(!saved?'本地存储不可用':complete?`已选 ${boxes(live()).filter(el=>el.checked).length}/${desired.size} · 已记住`:'部分未更改，已记住实际选择');
      }finally{if(generation===gen)lock(false);}
    });
    function forget(){const a=write(keys.space,null),b=write(keys.review,null);setStatus(a&&b?'已忘记':'本地存储不可用');}
    make('忘记','清除本空间的扩展名、展示选项和本评审的路径记忆，不改变当前勾选',forget);
    bar.append(status);section.insertBefore(bar,group);
    ctx={section,bar,keys,cancel:()=>{generation++;abort.abort();bar.remove();}};
    function interact(){if(busy){generation++;lock(false);}}
    // Capture before React re-renders the input; never sample review checkboxes outside the filter.
    on(panel,'change',e=>{
      if(replay||!enabled())return;const t=e.target,g=live();if(!g)return;
      if(boxes(g).includes(t)){interact();result(saveExt());return;}
      for(const [k,el] of switches(section))if(el===t){interact();const prefs=read(keys.space)||{};prefs.types={...object(prefs.types),[k]:el.checked};result(write(keys.space,prefs));return;}
    },true);
    function savePath(e){if(replay||!enabled())return;for(const [k,el] of fields(section))if(el===e.target){interact();result(write(keys.review,{...(read(keys.review)||{}),[k]:el.value}));return;}}
    on(section,'input',savePath,true);on(section,'change',savePath,true);
    on(panel,'click',e=>{const b=e.target.closest?.('button');if(b && section.previousElementSibling?.contains(b) && /^(重置|reset)$/i.test(norm(b))){interact();forget();}},true);
    // Restore once for this panel instance; matching by extension avoids row-order bugs.
    async function restore(){const prefs=read(keys.space)||{},paths=read(keys.review)||{};const g=live();if(!g)return;
      const gen=++generation,ok=()=>!!live()&&gen===generation;
      const owned=autoButton,epoch=userEpoch;
      autoButton=null;clearTimeout(autoRequest);
      const states=object(prefs.ext),types=object(prefs.types);
      lock(true);try{
        const wants=new Map();for(const el of boxes(g)){const v=own(states,el.value)?states[el.value]:prefs.fallback;if(typeof v==='boolean')wants.set(el.value,v);}
        if(!await apply(wants,ext,ok))return;
        if(!await apply(Object.entries(types).filter(([,v])=>typeof v==='boolean'),k=>switches(section).get(k),ok))return;
        for(const [k,el] of fields(section)){if(!ok())return;if(typeof paths[k]==='string'){replay=true;try{setText(el,paths[k]);}finally{replay=false;}}}
        if(wants.size||Object.keys(types).length||Object.keys(paths).length)setStatus('已恢复');
      }finally{
        if(generation===gen)lock(false);
        if(owned&&owned.isConnected&&ok()&&epoch===userEpoch&&!panel.closest('[hidden],[aria-hidden="true"]')&&panel.getClientRects().length)owned.click();
      }
    }
    void restore();
  }
  function scan(){frame=0;const keys=scope();if(!same(session,keys)){stop();session=keys;autoTried=false;autoButton=null;clearTimeout(autoRequest);}
    if(!keys)return;
    for(const g of document.querySelectorAll(`${popupSel} ${groupSel}`)){const section=identify(g);if(section&&!section.closest('[hidden],[aria-hidden="true"]')){mount(g,section,keys);return;}}
    stop();
    if(autoTried||(!read(keys.space)&&!read(keys.review)))return;
    // Bits mounts the controls lazily. Open only the verified file-filter trigger,
    // once per review, and close only our own popup unless the user interacts.
    const b=[...document.querySelectorAll(triggerSel)].find(el=>el.querySelector('.force-icon-filter')&&!el.disabled&&el.getClientRects().length);
    if(b){autoTried=true;autoButton=b;b.click();autoRequest=setTimeout(()=>{autoButton=null;},2500);}
  }
  function schedule(){if(!frame)frame=requestAnimationFrame(scan);}
  for(const event of ['pointerdown','keydown'])document.addEventListener(event,e=>{if(e.isTrusted){userEpoch++;autoButton=null;}},true);
  new MutationObserver(records=>{
    if(typeof document==='undefined'||typeof location==='undefined')return;
    if(!route()&&!ctx)return;
    if(ctx&&!ctx.bar.isConnected){schedule();return;}
    for(const r of records){if(r.target.nodeType===1&&r.target.closest(popupSel)){schedule();return;}
      for(const n of r.addedNodes)if(n.nodeType===1&&(n.matches(`${popupSel}, ${triggerSel}`)||n.querySelector(`${popupSel}, ${triggerSel}`))){schedule();return;}}
  }).observe(document.documentElement,{subtree:true,childList:true});
  window.addEventListener('popstate',schedule);window.navigation?.addEventListener('currententrychange',schedule);scan();
})();
