// ==UserScript==
// @name         Bits Code Review · 文件扩展名批量筛选
// @namespace    github.com/wzp-coding/codebase-issue-sidebar
// @version      1.0.0
// @description  为 Bits 文件变动面板内的扩展名复选框增加全选、反选和清空；保留原有的路径过滤和评审状态。
// @match        https://bits.bytedance.net/*
// @downloadURL  https://raw.githubusercontent.com/wzp-coding/codebase-issue-sidebar/master/bits-review-extension-filter.user.js
// @updateURL    https://raw.githubusercontent.com/wzp-coding/codebase-issue-sidebar/master/bits-review-extension-filter.user.js
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';
  const reviewRoute = () => /^\/devops\/[^/]+\/develop\/detail\/[^/]+\/change\/[^/]+\/changes(?:\/|$)/.test(location.pathname);
  const groupSel = '.arco-checkbox-group';
  const popupSel = '.arco-dropdown';
  const barSel = '[data-bits-extension-tools]';
  const titleMatch = /^(?:按文件扩展名(?:过滤|筛选)|filter by file extensions?)$/i;
  const titleOf = (el) => el.textContent.replace(/\s+/g, ' ').trim();
  const inputs = (group) => [...group.querySelectorAll('input[type="checkbox"][value]')].filter(el => el.closest(groupSel) === group && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  const nextPaint = () => new Promise(resolve => setTimeout(resolve, 25));

  // The extension group and path filters share a panel, while other checkbox
  // groups have different headings. Never fall back to page-wide checkboxes.
  function identify(group) {
    if (!group?.isConnected || !group.closest(popupSel)) return null;
    const section = group.parentElement, header = section?.previousElementSibling;
    if (!header || ![...header.children].some(el => titleMatch.test(titleOf(el)))) return null;
    return section;
  }
  function getGroup(section) {
    const group = [...section.children].find(el => el.matches(groupSel));
    return group && identify(group) === section ? group : null;
  }
  function mount(group, section) {
    if ([...section.children].some(el => el.matches(barSel))) return;
    const bar = document.createElement('div');
    bar.dataset.bitsExtensionTools = '';
    bar.setAttribute('role','group');
    bar.setAttribute('aria-label','扩展名批量选择');
    bar.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:4px;margin-bottom:-8px';
    const status = document.createElement('span');
    status.setAttribute('role','status'); status.style.cssText = 'font-size:11px;color:var(--color-text-3,#64748b)';
    const buttons = [];
    let running = false;
    const modes = [['all','全选','勾选全部扩展名'],['invert','反选','逐项反转当前选择'],['none','清空','取消勾选全部扩展名']];
    for (const [mode,label,tip] of modes) {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = label; button.title = tip;
      button.style.cssText = 'font:inherit;font-size:12px;line-height:20px;padding:0 7px;cursor:pointer;border-radius:4px;border:1px solid var(--color-border-2,#d5dbe3);background:var(--color-bg-2,#fff);color:var(--color-text-1,#1d2939)';
      buttons.push(button); bar.append(button);
      button.addEventListener('click', async event => {
        event.preventDefault(); event.stopPropagation();
        const initial = getGroup(section);
        if (running || !reviewRoute() || !initial || section.closest('[hidden],[aria-hidden="true"]')) return;
        const path = location.pathname, before = inputs(initial);
        const desired = new Map(before.map(el => [el.value, mode === 'invert' ? !el.checked : mode === 'all']));
        if (!before.length || desired.size !== before.length) { status.textContent = '无法识别扩展名'; return; }
        running = true; buttons.forEach(b => { b.disabled = true; });
        status.textContent = '处理中…';
        const current = () => bar.isConnected && path === location.pathname && !section.closest('[hidden],[aria-hidden="true"]') && getGroup(section);
        try {
          for (const [value,want] of desired) {
            const live = current(); if (!live) return;
            // React may replace input elements as it re-filters the diff. Resolve by
            // extension value each time, and use native clicks to notify the host.
            const el = inputs(live).find(box => box.value === value);
            if (el && el.checked !== want) { el.click(); await nextPaint(); }
          }
          const live = current(); if (!live) return;
          const actual = new Map(inputs(live).map(el => [el.value,el.checked]));
          const complete = [...desired].every(([v,on]) => actual.get(v) === on);
          status.textContent = complete ? `已选 ${[...actual.values()].filter(Boolean).length}/${actual.size}` : '部分未更改，请重试';
        } finally { running = false; buttons.forEach(b => { b.disabled = false; }); }
      });
    }
    section.addEventListener('change', () => { if (!running) status.textContent = ''; });
    bar.append(status);
    section.insertBefore(bar, group);
  }
  let frame = 0;
  function scan() {
    frame = 0;
    if (!reviewRoute()) { document.querySelectorAll(barSel).forEach(el=>el.remove()); return; }
    for (const group of document.querySelectorAll(`${popupSel} ${groupSel}`)) {
      const section = identify(group); if (section) mount(group, section);
    }
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(scan); }
  new MutationObserver(records => {
    if (typeof document === 'undefined' || typeof location === 'undefined') return;
    if (!reviewRoute() && !document.querySelector(barSel)) return;
    // Ignore churn in the diff body: only a popup/group insertion or a popup
    // subtree change can introduce the extension section.
    for (const record of records) {
      if (record.target.nodeType === 1 && record.target.closest(popupSel)) { schedule(); return; }
      for (const node of record.addedNodes) if (node.nodeType === 1 && (node.matches(popupSel) || node.querySelector(popupSel))) { schedule(); return; }
    }
  }).observe(document.documentElement,{subtree:true,childList:true});
  window.addEventListener('popstate', schedule);
  window.navigation?.addEventListener('currententrychange', schedule);
  scan();
})();
