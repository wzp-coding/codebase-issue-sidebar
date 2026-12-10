// ==UserScript==
// @name         Bits Code Review · 文件扩展名批量筛选
// @namespace    github.com/wzp-coding/codebase-issue-sidebar
// @version      1.3.1
// @description  支持 Bits 研发流程评审和仓库 MR：批量勾选扩展名，一键排除 Test、E2E、Storybook、SVG，并在本机记住筛选。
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
  const triggerSel='[class*="actionBarLeftFilter"] button,[class*="actionBarRightOperationsLeftSlot"] button';
  const norm=el=>(el?.textContent||'').trim().replace(/\s+/g,' ');
  function route(path=location.pathname){
    const dev=path.match(/^\/devops\/([^/]+)\/develop\/detail\/([^/]+)\/change\/([^/]+)(?:(\/changes)(?:\/.*)?)?\/?$/);
    if(dev)return {kind:'devops',space:dev[1],review:dev.slice(1,4).join('/'),needsFilesPane:!dev[4]};
    const mr=path.match(/^\/code\/((?:[^/]+\/)+[^/]+)\/merge_requests\/(\d+)(?:\/(?:changes|diffs))?\/?$/);
    return mr?{kind:'mr',repo:mr[1],review:mr[2]}:null;
  }
  function filesPane(){
    for(const tab of document.querySelectorAll('[role="tab"][aria-selected="true"][id]')){
      if(!/^(?:文件(?:变动|变更|改动)|(?:file )?changes|files changed|diffs)(?:\s*[·(（:]|\s*$)/i.test(norm(tab)))continue;
      const panel=[...document.querySelectorAll('[role="tabpanel"][aria-labelledby]')].find(el=>el.getAttribute('aria-labelledby')===tab.id);
      if(panel && !panel.closest('[hidden],[aria-hidden="true"]'))return panel;
    }
    return null;
  }
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const prefix='bits-review-filters:v1:';
  const read=k=>{try{const v=JSON.parse(localStorage.getItem(k));return v && typeof v==='object' && !Array.isArray(v)?v:null;}catch{return null;}};
  const write=(k,v)=>{try{v===null?localStorage.removeItem(k):localStorage.setItem(k,JSON.stringify(v));return true;}catch{return false;}};
  const object=v=>v && typeof v==='object' && !Array.isArray(v)?v:{};
  const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
  const typeLabels=new Map([['展示删除的文件','deleted'],['展示已查看的文件','viewed'],['展示与我无关的文件','unrelated'],['Show deleted files','deleted'],['Show viewed files','viewed'],['Show unrelated files','unrelated']]);
  const pathHints=new Map([['src/**,lib/**','include'],['spec/**','exclude']]);
  const presets=new Map([
    ['Test',['**/test/**','**/tests/**','**/__tests__/**','**/*.test.*','**/*.spec.*']],
    ['E2E',['**/e2e/**','**/*.e2e.*']],
    ['Storybook',['**/.storybook/**','**/storybook/**','**/stories/**','**/*.stories.*']],
    ['SVG',['**/*.svg','**/*.SVG']],
  ]);
  // Split only top-level separators; keep existing brace/extglob expressions,
  // character classes and escaped commas in a user's manual patterns intact.
  function patterns(value){
    const chunks=[];let start=0,brace=0,paren=0,inClass=false,escaped=false;
    for(let i=0;i<value.length;i++){
      const c=value[i];
      if(escaped){escaped=false;continue;}
      if(c==='\\'){escaped=true;continue;}
      if(inClass){if(c===']')inClass=false;continue;}
      if(c==='[')inClass=true;
      else if(c==='{')brace++;
      else if(c==='}'&&brace)brace--;
      else if(c==='(')paren++;
      else if(c===')'&&paren)paren--;
      else if(c===','&&!brace&&!paren){chunks.push(value.slice(start,i));start=i+1;}
    }
    chunks.push(value.slice(start));return chunks;
  }
  const names=chunks=>new Set(chunks.map(v=>v.trim()).filter(Boolean));
  const presetRules=ids=>new Set([...ids].flatMap(id=>presets.get(id)||[]));
  function scope(){
    const r=route();if(!r)return null;
    // Keep existing DevOps memory intact; repository MRs use a separate namespace.
    return r.kind==='devops'?{space:prefix+'space:'+r.space,review:prefix+'review:'+r.review,needsFilesPane:r.needsFilesPane}:
      {space:prefix+'repo:'+r.repo,review:prefix+'mr:'+r.repo+'/'+r.review,needsFilesPane:true};
  }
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
    if(ctx?.section===section && ctx.bar.isConnected && same(keys,ctx.keys)){ctx.attachQuick();return;}
    stop();
    const panel=section.parentElement,bar=document.createElement('div'),status=document.createElement('span');
    const abort=new AbortController(), signal=abort.signal;
    const enabled=()=>!signal.aborted && bar.isConnected && same(scope(),keys);
    const live=()=>enabled() && [...section.children].find(n=>n.matches(groupSel) && identify(n)===section);
    const buttons=[];let busy=false, replay=false, generation=0;
    const on=(node,type,fn,capture=false)=>node.addEventListener(type,fn,{capture,signal});
    const setStatus=s=>{if(status.textContent!==s)status.textContent=s;};
    function lock(value){busy=value; buttons.forEach(b=>b.disabled=value);renderQuick();}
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
    const quick=document.createElement('div');
    quick.setAttribute('role','group');quick.setAttribute('aria-label','常用排除规则');
    quick.style.cssText='display:flex;align-items:center;flex-wrap:wrap;gap:4px;margin-top:6px';
    const quickButtons=new Map();
    const savedPaths=read(keys.review)||{};
    let enabledPresets=new Set(Array.isArray(savedPaths.presets)?savedPaths.presets.filter(id=>presets.has(id)):[]);
    let owned=new Set(Array.isArray(savedPaths.presetRules)?savedPaths.presetRules.filter(rule=>presetRules(presets.keys()).has(rule)):[]);
    function renderQuick(){
      const all=enabledPresets.size===presets.size;
      const label=all?'取消一键排除':'一键排除';
      const main=quickButtons.get('all');
      if(main.textContent!==label)main.textContent=label;
      for(const [id,b] of quickButtons){
        const active=id==='all'?all:enabledPresets.has(id);
        b.setAttribute('aria-pressed',String(active));
        b.style.color=active?'#165dff':'var(--color-text-1,#1d2939)';
        b.style.background=active?'#e8f3ff':'var(--color-bg-2,#fff)';
        b.disabled=busy;
      }
    }
    function trackManual(value){
      const existing=names(patterns(value));
      owned=new Set([...owned].filter(rule=>existing.has(rule)));
      enabledPresets=new Set([...enabledPresets].filter(id=>presets.get(id).every(rule=>existing.has(rule))));
      renderQuick();
    }
    function saveExclude(value){
      return write(keys.review,{...(read(keys.review)||{}),exclude:value,presets:[...enabledPresets],presetRules:[...owned]});
    }
    function selectPreset(id){
      const input=fields(section).get('exclude');if(!input)return;
      const current=input.value;
      trackManual(current);
      if(id==='all')enabledPresets=enabledPresets.size===presets.size?new Set():new Set(presets.keys());
      else if(enabledPresets.has(id))enabledPresets.delete(id);else enabledPresets.add(id);
      const required=presetRules(enabledPresets);
      // Only delete tokens inserted by this script. A rule that was already in
      // the input before applying a preset belongs to the user, even if it matches.
      const parts=patterns(current).filter(p=>!owned.has(p.trim())||required.has(p.trim()));
      const present=names(parts);
      const added=[...required].filter(p=>!present.has(p));
      owned=new Set([...owned].filter(p=>required.has(p)&&present.has(p)).concat(added));
      const base=parts.join(',');
      const next=added.length?(base.trim()?base.replace(/(?:,\s*)+$/,'')+',':'')+added.join(','):base;
      replay=true;try{setText(input,next);}finally{replay=false;}
      renderQuick();result(saveExclude(next));
    }
    for(const id of ['all',...presets.keys()]){
      const b=document.createElement('button');b.type='button';b.textContent=id==='all'?'一键排除':id;
      b.title=id==='all'?'批量切换四类文件，只改文件不包括条件':presets.get(id).join(', ');
      b.style.cssText='font:inherit;font-size:12px;line-height:19px;padding:0 6px;cursor:pointer;border:1px solid var(--color-border-2,#d5dbe3);border-radius:4px';
      on(b,'click',e=>{e.preventDefault();e.stopPropagation();if(enabled()&&!busy)selectPreset(id);});
      quickButtons.set(id,b);quick.append(b);
    }
    function attachQuick(){
      const input=fields(section).get('exclude');if(!input){quick.remove();return;}
      // Keep the buttons just under the field, without inserting inside a label.
      let row=input;
      while(row.parentElement&&row.parentElement!==section)row=row.parentElement;
      if(row.nextElementSibling!==quick)row.after(quick);
    }
    renderQuick();attachQuick();
    ctx={section,bar,keys,attachQuick,cancel:()=>{generation++;abort.abort();bar.remove();quick.remove();}};
    function interact(){if(busy){generation++;lock(false);}}
    // Capture before React re-renders the input; never sample review checkboxes outside the filter.
    on(panel,'change',e=>{
      if(replay||!enabled())return;const t=e.target,g=live();if(!g)return;
      if(boxes(g).includes(t)){interact();result(saveExt());return;}
      for(const [k,el] of switches(section))if(el===t){interact();const prefs=read(keys.space)||{};prefs.types={...object(prefs.types),[k]:el.checked};result(write(keys.space,prefs));return;}
    },true);
    function savePath(e){
      if(replay||!enabled())return;
      for(const [k,el] of fields(section))if(el===e.target){
        interact();
        if(k==='exclude'){trackManual(el.value);result(saveExclude(el.value));}
        else result(write(keys.review,{...(read(keys.review)||{}),[k]:el.value}));
        return;
      }
    }
    on(section,'input',savePath,true);on(section,'change',savePath,true);
    on(panel,'click',e=>{
      const b=e.target.closest?.('button');
      if(b && section.previousElementSibling?.contains(b) && /^(重置|reset)$/i.test(norm(b))){
        interact();forget();
        setTimeout(()=>{if(enabled())trackManual(fields(section).get('exclude')?.value||'');},0);
      }
    },true);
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
  function scan(){
    frame=0;const keys=scope();
    if(!same(session,keys)){stop();session=keys;autoTried=false;autoButton=null;clearTimeout(autoRequest);}
    if(!keys)return;
    const pane=keys.needsFilesPane?filesPane():document;
    if(!pane){stop();autoTried=false;autoButton=null;clearTimeout(autoRequest);return;}
    for(const g of pane.querySelectorAll(`${popupSel} ${groupSel}`)){
      const section=identify(g);
      if(section&&!section.closest('[hidden],[aria-hidden="true"]')){mount(g,section,keys);return;}
    }
    stop();
    if(autoTried||(!read(keys.space)&&!read(keys.review)))return;
    // Narrow layouts put the same filter icon in the right operation slot.
    const b=[...pane.querySelectorAll(triggerSel)].find(el=>el.querySelector('.force-icon-filter')&&!el.disabled&&el.getClientRects().length);
    if(b){autoTried=true;autoButton=b;autoRequest=setTimeout(()=>{autoButton=null;},2500);b.click();}
  }
  function schedule(){if(!frame)frame=requestAnimationFrame(scan);}
  for(const event of ['pointerdown','keydown'])document.addEventListener(event,e=>{if(e.isTrusted){userEpoch++;autoButton=null;}},true);
  new MutationObserver(records=>{
    if(typeof document==='undefined'||typeof location==='undefined')return;
    if(!route()&&!ctx)return;
    if(ctx&&!ctx.bar.isConnected){schedule();return;}
    for(const r of records){
      if(r.target.nodeType===1&&(r.target.closest(popupSel)||r.target.matches('[role="tab"],[role="tabpanel"]'))){schedule();return;}
      for(const n of r.addedNodes)if(n.nodeType===1&&(n.matches(`${popupSel}, ${triggerSel}`)||n.querySelector(`${popupSel}, ${triggerSel}`))){schedule();return;}}
  }).observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-selected','hidden','aria-hidden']});
  window.addEventListener('popstate',schedule);window.navigation?.addEventListener('currententrychange',schedule);scan();
})();
