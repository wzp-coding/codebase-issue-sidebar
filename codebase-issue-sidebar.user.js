// ==UserScript==
// @name         Codebase Issue 侧栏 · 通用版
// @namespace    codebase-issue-sidebar
// @version      2.2.0
// @description  仓库 Issue 列表和详情使用全仓目录；Dashboard 使用当前视图已渲染的 Issue，支持搜索、组合筛选及按更新时间或创建时间筛选快捷日期和自定义范围。
// @match        https://code.byted.org/*
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  // Match the route suffix, not viewId, query strings, hashes or a hard-coded group.
  function route(pathname) {
    if (/^\/dashboard\/issues\/*$/.test(pathname)) {
      const view = new URLSearchParams(location.search).get('viewId') || '';
      return { type: 'dashboard', scope: `dashboard:${view}` };
    }
    const match = /^\/((?:[^/]+\/)+[^/]+)\/issues(?:\/(\d+))?\/*$/.exec(pathname);
    if (!match) return { type: 'other' };
    try {
      const segments = match[1].split('/').map(decodeURIComponent);
      // Do not interpret site infrastructure or a file named 'issues' as a repository.
      if (['_', 'api'].includes(segments[0]) || segments.some(s => /[\/\\\u0000-\u001f]/.test(s) || s === '.' || s === '..') ||
          segments.slice(2).some(s => ['tree', 'blob', 'raw', 'commit', 'commits', 'merge_requests', '-'].includes(s))) return { type: 'other' };
      return { type: match[2] ? 'issue' : 'list', id: match[2], scope: `repo:${segments.join('/')}`, repoPath: segments.join('/'), list: `/${match[1]}/issues` };
    } catch { return { type: 'other' }; }
  }

  // Exactly one repository instance at a time. A new instance gets new closures,
  // storage keys, DOM, timers and an abort signal, even on same-document navigation.
  let active = null;
  function syncRoute() {
    const current = route(location.pathname);
    if (active && active.scope !== current.scope) {
      active.dispose();
      active = null;
    }
    if (!current.scope) return;
    if (!active) active = createSidebar(current);
    active.check();
  }
  window.addEventListener('popstate', syncRoute);
  window.navigation?.addEventListener('currententrychange', syncRoute);
  window.setInterval(syncRoute, 400); // Also handles late/replaced page containers.
  syncRoute();

  function createSidebar({ scope, type, repoPath: REPO_PATH, list: LIST }) {
    const dashboard = type === 'dashboard';
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && route(location.pathname).scope === scope;
    const KEY = `codebase:issue-sidebar:6:${encodeURIComponent(scope)}`;
    const SNAPSHOT_KEY = `${KEY}:snapshot`; // Keep v2.0 filters; refresh legacy snapshots once for timestamps.
    const FILTER_KEYS = {
      query: `${KEY}:query`,
      status: `${KEY}:status-set`,
      milestone: `${KEY}:milestone-set`,
      label: `${KEY}:label-set`,
      people: `${KEY}:people-set`,
    };
    const MAIN = '#vecode-scroll-container';
    const NO_LABEL = '__none__';
    const NO_MILESTONE = '__none__';
    const UNASSIGNED = '__none__';
    const API_BASE = '/api/v2/';
    const TOKEN_URL = '/_/api/v1/users/self/token';
    const REFRESH_MS = 90_000;
    const PAGE_SIZE = 100;
    const MAX_ISSUES = 2_000;
    const STATUS_TABS = [
      ['backlog', 'Backlog'],
      ['todo', 'Todo'],
      ['in_progress', 'In progress'],
      ['done', 'Done'],
      ['canceled', 'Canceled'],
    ];
    const STATUS_LABEL = new Map(STATUS_TABS);
    const KNOWN_STATUSES = new Set(STATUS_TABS.map(([value]) => value));
    const getStore = (key) => { try { return sessionStorage.getItem(key); } catch { return null; } };
    const setStore = (key, value) => { try { sessionStorage.setItem(key, value); } catch { /* Keep in memory. */ } };
    const compact = window.matchMedia('(max-width: 1024px)');
    const normalize = (text) => (text || '').toString().trim().replace(/\s+/g, ' ');
    // Local calendar days, not rolling 24-hour periods (including across DST).
    const presets = new Map([['today','今天'], ['yesterday','昨天'], ['three','近三天'], ['week','近一周']]);
    const midnight = (offset, now = new Date()) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).getTime();
    const olderPresets = new Map([['weekAgo','一周前'], ['monthAgo','一个月前']]);
    function localDate(value) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
      const [y,m,d] = value.split('-').map(Number), day = new Date(0);
      day.setFullYear(y,m-1,d); day.setHours(0,0,0,0);
      return y > 0 && day.getFullYear() === y && day.getMonth() === m-1 && day.getDate() === d ? day : null;
    }
    function customBounds(start, end) {
      const a = localDate(start), b = localDate(end);
      if ((!start && !end) || (start && !a) || (end && !b) || (a && b && +a > +b)) return null;
      return [a ? +a : -Infinity, b ? midnight(1,b) : Infinity];
    }
    function timeRange(preset, now = new Date()) {
      if (preset === 'custom') return customBounds(rangeStart, rangeEnd);
      if (olderPresets.has(preset)) {
        const y = now.getFullYear(), m = now.getMonth();
        const anchor = preset === 'weekAgo' ? new Date(midnight(-7,now)) :
          new Date(y, m-1, Math.min(now.getDate(), new Date(y,m,0).getDate()));
        return [olderMode === 'through' ? -Infinity : +anchor, midnight(1,anchor)];
      }
      const from = {today: 0, yesterday: -1, three: -2, week: -6}[preset];
      return from === undefined ? null : [midnight(from, now), midnight(preset === 'yesterday' ? 0 : 1, now)];
    }
    function timestamp(value) {
      if (typeof value !== 'string' && typeof value !== 'number') return null;
      const s = String(value).trim();
      if (!s) return null;
      if (/^\d{10}(?:\.\d+)?$|^\d{13}$|^\d{16}$|^\d{19}$/.test(s)) {
        const n = Number(s), digits = s.split('.')[0].length;
        return digits <= 10 ? n * 1000 : n / 10 ** (digits - 13);
      }
      const isoDate = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:$|\s|T)/.exec(s);
      if (isoDate) {
        const [,y,m,d] = isoDate, local = new Date(+y,+m-1,+d);
        if (local.getFullYear() !== +y || local.getMonth() + 1 !== +m || local.getDate() !== +d) return null;
        if (s === isoDate[0].trim()) return local.getTime();
        const rest = s.slice(isoDate[0].trimEnd().replace(/T$/, '').length).trim().replace(/^T/, '');
        const ms = Date.parse(`${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}T${rest}`);
        return Number.isFinite(ms) ? ms : null;
      }
      if (/^(今天|today)(?:\s|$)/i.test(s)) return midnight(0);
      if (/^(昨天|yesterday)(?:\s|$)/i.test(s)) return midnight(-1);
      if (/^(刚刚|just now)$/i.test(s)) return midnight(0);
      const rel = /^(\d+)\s*(秒钟?|分钟|小时|天)前$/.exec(s) || /^(\d+)\s+(seconds?|minutes?|hours?|days?) ago$/i.exec(s);
      if (rel) {
        const n = Number(rel[1]), unit = rel[2].toLowerCase();
        if (/^(天|day)/.test(unit)) return midnight(-n);
        return midnight(0, new Date(Date.now() - n * (/^(小时|hour)/.test(unit) ? 3600000 : /^(分钟|minute)/.test(unit) ? 60000 : 1000)));
      }
      // Only parse unambiguous absolute dates in other display formats.
      if (!/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i.test(s) || !/\b\d{4}\b/.test(s)) return null;
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? ms : null;
    }
    function timeFromCell(cell) {
      if (!cell) return null;
      for (const el of [cell, ...cell.querySelectorAll('[datetime],[data-timestamp],[title]')]) {
        for (const attr of ['datetime','data-timestamp','title']) {
          const t = timestamp(el.getAttribute(attr));
          if (t !== null) return t;
        }
      }
      return timestamp(cell.textContent);
    }
    function hexToRgb(hex) {
      const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
      if (!match) return null;
      const value = parseInt(match[1], 16);
      return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
    }
    function relativeLuminance({ r, g, b }) {
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
    // ---------------------------------------------------------------------------
    // UI state
    // ---------------------------------------------------------------------------

    const collapseKey = () => `${KEY}:collapsed:${compact.matches ? 'compact' : 'wide'}`;
    function initialCollapse() {
      try {
        const value = sessionStorage.getItem(collapseKey());
        if (value === 'true' || value === 'false') return value === 'true';
      } catch { /* Use the responsive default. */ }
      return compact.matches;
    }

    let main = null;
    let mounted = false;
    let collapsed = initialCollapse();
    let lastLocation = '';
    let query = getStore(FILTER_KEYS.query) || '';
    const loadSet = (key) => {
      try {
        const raw = JSON.parse(getStore(key) || '[]');
        return new Set(Array.isArray(raw) ? raw.filter((v) => typeof v === 'string') : []);
      } catch { return new Set(); }
    };
    // Filters are multi-select: OR inside one dimension, AND across dimensions.
    let statusSet = loadSet(FILTER_KEYS.status);
    let milestoneSet = loadSet(FILTER_KEYS.milestone);
    let labelSet = loadSet(FILTER_KEYS.label);
    let peopleSet = loadSet(FILTER_KEYS.people);
    let dateField = getStore(`${KEY}:date-field`) === 'createdAt' ? 'createdAt' : 'updatedAt';
    let datePreset = getStore(`${KEY}:date-preset`) || '';
    let rangeStart = getStore(`${KEY}:range-start`) || '', rangeEnd = getStore(`${KEY}:range-end`) || '';
    let olderMode = getStore(`${KEY}:older-mode`) === 'through' ? 'through' : 'day';
    if (!presets.has(datePreset) && !olderPresets.has(datePreset) && !(datePreset === 'custom' && customBounds(rangeStart,rangeEnd))) datePreset = '';
    let renderedDay = '';

    // The single repo-wide snapshot. All filtering happens on this full set, so
    // the result is identical to server-side filtering, on list and detail pages.
    let snapshot = dashboard ? null : readSnapshot();
    let dashboardSignature = null;
    let rowTargets = new Map();
    let loading = false;
    let loadError = '';
    let inflightToken = 0;
    let refreshTimer = 0;
    let renderKey = '';
    let timer = 0;
    let jwtToken = '';
    let repoId = '';

    function readSnapshot() {
      try {
        const value = JSON.parse(sessionStorage.getItem(SNAPSHOT_KEY) || 'null');
        if (value && Array.isArray(value.items)) return value.dateSchema === 1 ? value : {...value, fetchedAt: 0};
      } catch { /* Start without a cache. */ }
      return null;
    }
    function persistSnapshot() {
      try { sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot)); } catch { /* Keep in memory. */ }
    }

    // ---------------------------------------------------------------------------
    // Codebase data API (same-origin, authenticated with the site's own user JWT).
    // ---------------------------------------------------------------------------

    async function apiAction(action, body, { retry = true } = {}) {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (jwtToken) {
        headers.Authorization = `Codebase-User-JWT ${jwtToken}`;
        headers['X-Code-User-JWT'] = jwtToken;
      }
      let res;
      try {
        res = await fetch(`${API_BASE}?Action=${encodeURIComponent(action)}`, {
          method: 'POST',
          headers,
          credentials: 'include',
          signal,
          body: JSON.stringify(body || {}),
        });
      } catch {
        throw new Error('network');
      }
      if (res.status === 401 && jwtToken && retry) {
        jwtToken = '';
        await mintToken();
        return apiAction(action, body, { retry: false });
      }
      if (!res.ok) throw new Error(`http ${res.status}`);
      const payload = await res.json();
      const apiError = payload?.ResponseMetadata?.Error;
      if (apiError) throw new Error(apiError.Code || 'api error');
      return payload.Result || {};
    }

    async function mintToken() {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        credentials: 'include',
        signal,
      });
      if (!res.ok) throw new Error(`token http ${res.status}`);
      const data = await res.json();
      const token = (data?.['Codebase-User-JWT'] || '').trim();
      if (!token) throw new Error('token missing');
      jwtToken = token;
    }

    async function ensureRepoId() {
      if (repoId) return;
      const repo = await apiAction('GetRepository', { Path: REPO_PATH });
      const id = String(repo.Repository?.Id || '');
      if (!id) throw new Error('repo id missing');
      repoId = id;
    }

    // A person can have multiple usernames. Merge by display name at the item level.
    function apiItem(raw) {
      const labels = [];
      const labelNames = new Set();
      for (const label of raw.Labels || []) {
        const name = normalize(label.Name);
        if (!name || labelNames.has(name)) continue;
        labelNames.add(name);
        labels.push({ name, color: normalize(label.Color) || null });
      }
      const assignees = [];
      const seenNames = new Set();
      for (const person of raw.Assignees || []) {
        const username = normalize(person.Username);
        const name = normalize(person.DisplayName?.Content) || username;
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);
        assignees.push({ username, name });
      }
      const milestone = raw.Milestone?.Id
        ? { id: String(raw.Milestone.Id), title: normalize(raw.Milestone.Title) || `#${raw.Milestone.Number || ''}` }
        : null;
      return {
        id: String(raw.Number),
        title: normalize(raw.Title),
        status: normalize(raw.Status).toLowerCase(),
        updatedAt: timestamp(raw.UpdatedAt ?? raw.UpdateTime ?? raw.updated_at),
        createdAt: timestamp(raw.CreatedAt ?? raw.CreateTime ?? raw.created_at),
        labels,
        assignees,
        milestone,
      };
    }

    async function fetchMilestones() {
      // ListMilestones covers milestones with zero linked issues too; fall back to
      // whatever the issue snapshot carries if the call fails.
      try {
        const result = await apiAction('ListMilestones', {
          RepoId: repoId, PageNumber: 1, PageSize: 100,
        });
        return (result.Milestones || [])
          .filter((m) => m?.Id)
          .map((m) => ({ id: String(m.Id), title: normalize(m.Title), closed: normalize(m.Status) !== 'open' }));
      } catch {
        return [];
      }
    }

    async function fetchAll() {
      const items = [];
      let page = 1;
      let total = null;
      for (;;) {
        const result = await apiAction('SearchRepoIssues', {
          RepoId: repoId,
          PageNumber: page,
          PageSize: PAGE_SIZE,
          SortBy: 'UpdatedAt',
          SortOrder: 'Desc',
          Filter: {},
          Selector: { Labels: true, Assignees: true, Milestone: true },
        });
        const batch = result.Issues || [];
        for (const raw of batch) if (raw.Number != null) items.push(apiItem(raw));
        total = typeof result.TotalCount === 'number' ? result.TotalCount : null;
        if (!batch.length || (total != null && items.length >= total) || items.length >= MAX_ISSUES) break;
        page += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      const milestones = await fetchMilestones();
      return { items: items.slice(0, MAX_ISSUES), total: total ?? items.length, milestones };
    }

    async function scan({ force = false } = {}) {
      if (!isCurrent() || loading) return;
      if (dashboard) { if (main) readDashboard(); render(route(location.pathname)); return; }
      if (!force && snapshot && Date.now() - (snapshot.fetchedAt || 0) < REFRESH_MS) {
        scheduleRefresh();
        return;
      }
      const token = inflightToken + 1;
      inflightToken = token;
      loading = true;
      loadError = '';
      render(route(location.pathname));
      try {
        if (!jwtToken) await mintToken();
        await ensureRepoId();
        const result = await fetchAll();
        if (token !== inflightToken || !isCurrent()) return; // superseded
        snapshot = {
          items: result.items, total: result.total,
          milestones: Array.isArray(result.milestones) ? result.milestones : [],
          fetchedAt: Date.now(), dateSchema: 1,
        };
        persistSnapshot();
        scheduleRefresh();
      } catch (error) {
        if (token !== inflightToken || !isCurrent()) return;
        loadError = String(error?.message || error);
      } finally {
        if (token === inflightToken) loading = false;
      }
      render(route(location.pathname));
    }

    function scheduleRefresh() {
      clearTimeout(refreshTimer);
      const remaining = REFRESH_MS - (Date.now() - (snapshot?.fetchedAt || 0));
      refreshTimer = window.setTimeout(() => void scan({ force: true }), Math.max(0, remaining));
    }

    // ---------------------------------------------------------------------------
    // Watch the page's own writes: when an issue's status/assignee/label is
    // changed from the right-hand pane, silently refetch so the directory stays
    // in sync. Passive interception only — requests and responses are untouched.
    // ---------------------------------------------------------------------------

    let mutationTimer = 0;
    let lastMutationScan = 0;
    function onRemoteMutation() {
      if (!isCurrent()) return;
      clearTimeout(mutationTimer);
      mutationTimer = window.setTimeout(() => {
        // Avoid double work when several writes land together or right after a scan.
        if (Date.now() - lastMutationScan < 1500) return;
        lastMutationScan = Date.now();
        void scan({ force: true });
      }, 700);
    }
    function actionOf(url) {
      try { return new URL(url, location.origin).searchParams.get('Action') || ''; } catch { return ''; }
    }
    const isWriteAction = (action) => !!action && !/^(Search|Get|List|BatchGet|Count|Check|Query)/i.test(action);
    function installWriteWatcher() {
      const currentFetch = window.fetch;
      let wrapped;
      if (typeof currentFetch === 'function') {
        wrapped = function (input, init) {
          const promise = currentFetch.apply(this, arguments);
          try {
            const url = typeof input === 'string' ? input : input?.url || '';
            const method = String(init?.method || (typeof input !== 'string' && input?.method) || 'GET').toUpperCase();
            const action = actionOf(url);
            if (url.includes('/api/v2/') && method !== 'GET' && isWriteAction(action)) {
              promise.then((res) => { if (res?.ok) onRemoteMutation(); }).catch(() => {});
            }
          } catch { /* Never break the page's own request. */ }
          return promise;
        };
        window.fetch = wrapped;
      }
      const xhrOpen = XMLHttpRequest.prototype.open;
      const xhrSend = XMLHttpRequest.prototype.send;
      const actionKey = Symbol();
      const wrappedOpen = function (method, url) {
        this[actionKey] = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
        return xhrOpen.apply(this, arguments);
      };
      const wrappedSend = function () {
        const meta = this[actionKey];
        if (meta && meta.url.includes('/api/v2/') && meta.method !== 'GET' && isWriteAction(actionOf(meta.url))) {
          this.addEventListener('load', () => { if (this.status >= 200 && this.status < 300) onRemoteMutation(); });
        }
        return xhrSend.apply(this, arguments);
      };
      XMLHttpRequest.prototype.open = wrappedOpen;
      XMLHttpRequest.prototype.send = wrappedSend;
      return () => {
        if (wrapped && window.fetch === wrapped) window.fetch = currentFetch;
        if (XMLHttpRequest.prototype.open === wrappedOpen) XMLHttpRequest.prototype.open = xhrOpen;
        if (XMLHttpRequest.prototype.send === wrappedSend) XMLHttpRequest.prototype.send = xhrSend;
      };
    }

    // ---------------------------------------------------------------------------
    // Sidebar markup
    // ---------------------------------------------------------------------------

    const SCRIPT_VERSION = '2.2.0';
    const host = document.createElement('aside');
    host.setAttribute('aria-label', 'Issue 目录');
    host.dataset.codebaseIssueSidebarVersion = SCRIPT_VERSION;
    host.dataset.repository = dashboard ? 'Dashboard' : REPO_PATH;
    const shadow = host.attachShadow({ mode: 'open' });
    // Static markup only. Issue titles are rendered with textContent below.
    shadow.innerHTML = `
      <style>
        :host{box-sizing:border-box;display:block;position:relative;flex:0 0 294px;min-width:0;min-height:0;z-index:8;
          font:13px/1.45 system-ui,sans-serif;color:var(--color-text-1,#182230);text-align:left}
        :host([data-collapsed]){flex-basis:36px}
        *{box-sizing:border-box} [hidden]{display:none!important}
        .panel,.reopen{background:var(--color-bg-2,#fff);border-right:1px solid var(--color-border-2,#e2e8f0)}
        .panel{display:flex;flex-direction:column;height:100%;max-height:100vh;overflow:hidden}
        .top,.actions{display:flex;align-items:center;gap:6px}
        .top{padding:12px 12px 6px;justify-content:space-between;font-size:14px}
        .top-right{display:flex;align-items:center;gap:6px}
        .version{margin-left:6px;color:var(--color-text-2,#526174);font-size:10px;font-weight:400;white-space:nowrap}
        .meta{padding:0 12px 8px;color:var(--color-text-2,#526174);font-size:12px;overflow-wrap:anywhere;
          display:flex;align-items:center;gap:6px;flex-wrap:wrap}
        .filter-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 4px 1px 8px;border-radius:999px;
          background:#e8f3ff;color:#165dff;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap}
        .filter-badge .badge-x{border:0;background:transparent;color:#165dff;border-radius:999px;
          width:16px;height:16px;padding:0;line-height:1;font-size:12px;display:inline-flex;align-items:center;justify-content:center}
        .filter-badge .badge-x:hover{background:#d4e8ff}
        button,.back{font:inherit;color:inherit;cursor:pointer;border:1px solid var(--color-border-2,#e2e8f0);
          border-radius:6px;background:transparent;padding:4px 8px;text-decoration:none;white-space:nowrap}
        button:disabled{opacity:.45;cursor:default}
        button:not(:disabled):hover,.back:hover{background:#f4f7fb}
        .refresh{padding:2px 7px;font-size:12px}
        .filters{display:grid;gap:5px;margin:0 10px 6px}
        .filter-tools{display:flex;align-items:stretch;gap:5px}
        .filter-tools .search{flex:1;min-width:0;padding:4px 7px}
        .filter-toggle{flex:none;font-size:12px;padding:3px 7px}
        .filter-toggle[aria-expanded="true"],.filter-toggle.has-value,.quick-date[aria-pressed="true"]{color:#165dff;background:#e8f3ff;border-color:#9ec4ff}
        .dates{display:flex;align-items:center;flex-wrap:wrap;gap:3px}
        .date-field,.quick-date{font:inherit;font-size:12px;color:inherit;border:1px solid var(--color-border-2,#e2e8f0);border-radius:5px;background:var(--color-bg-2,#fff);padding:2px 5px;line-height:18px}
        .date-field{cursor:pointer;padding:1px 0}
        .range-toggle{font-size:12px;padding:2px 4px;line-height:18px}
        .range-toggle.has-value{color:#165dff;background:#e8f3ff;border-color:#9ec4ff}
        .range-box{display:grid;gap:5px;padding:6px;border:1px solid var(--color-border-2,#e2e8f0);border-radius:6px}
        .older-row,.range-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
        .older-mode,.range-box input{min-width:0;font:inherit;font-size:12px;color:inherit;background:var(--color-bg-2,#fff);border:1px solid var(--color-border-2,#e2e8f0);border-radius:4px}
        .range-inputs{display:grid;grid-template-columns:1fr 1fr;gap:5px;min-width:0}
        .range-inputs label{min-width:0;font-size:11px;color:var(--color-text-2,#526174)}
        .range-inputs input{display:block;width:100%;height:26px;padding:1px 2px}
        .range-actions button{font-size:12px;padding:2px 6px}
        .range-error,.range-summary{font-size:11px;line-height:1.35;overflow-wrap:anywhere}
        .range-error{color:#b33b15}.range-summary{color:var(--color-text-2,#526174)}
        .advanced{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px}
        .advanced .ms-trigger{padding:3px 7px}
        .date-hint{font-size:11px;line-height:1.4;color:var(--color-text-2,#526174)}
        .search{font:inherit;color:inherit;background:var(--color-bg-2,#fff);width:100%;min-width:0;
          padding:7px 9px;border:1px solid var(--color-border-2,#e2e8f0);border-radius:6px}
        .search:focus{outline:none;border-color:#3871ee;box-shadow:0 0 0 2px rgba(56,113,238,.14)}
        .filter-row{display:flex;gap:6px;align-items:center}
        .filter-label{flex:1;min-width:0;display:grid;grid-template-columns:4.5em minmax(0,1fr);gap:6px;align-items:center}
        .filter-label>span{color:var(--color-text-2,#526174);font-size:12px}
        /* Multi-select dropdown */
        .ms{position:relative;min-width:0}
        .ms-trigger{display:flex;align-items:center;gap:6px;width:100%;font:inherit;text-align:left;cursor:pointer;
          color:var(--color-text-1,#182230);background:var(--color-bg-2,#fff);border:1px solid var(--color-border-2,#d9dfe8);
          border-radius:6px;padding:6px 9px;white-space:nowrap}
        .ms-trigger:hover{border-color:#a9b7cc}
        .ms-trigger.has-value{border-color:#3871ee;color:#165dff;background:#f5f9ff}
        .ms-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:12.5px}
        .ms-more{flex:none;font-size:11px;line-height:1;padding:2px 6px;border-radius:999px;background:#e8f3ff;color:#165dff;
          font-variant-numeric:tabular-nums}
        .ms-chevron{flex:none;width:7px;height:7px;border-right:1.6px solid currentColor;border-bottom:1.6px solid currentColor;
          transform:rotate(45deg);margin-top:-3px;transition:transform .15s}
        .ms-trigger.open .ms-chevron{transform:rotate(225deg);margin-top:2px}
        .ms-panel{position:fixed;z-index:9999;min-width:210px;max-width:calc(100vw - 24px);background:var(--color-bg-2,#fff);
          border:1px solid var(--color-border-2,#d9dfe8);border-radius:8px;box-shadow:0 10px 28px rgba(16,24,40,.18);padding:4px}
        .ms-list{max-height:250px;overflow:auto}
        .ms-item{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;cursor:pointer;
          font-size:12.5px;color:var(--color-text-1,#182230)}
        /* Fixed light tints: the host page's --color-fill-* vars can resolve dark. */
        .ms-item:hover{background:#eef4ff}
        .ms-selectall{border-bottom:1px solid #eef1f5;margin-bottom:3px;padding-bottom:6px;font-weight:600}
        .ms-check{accent-color:#3871ee;margin:0;flex:none}
        .ms-item .cnt{margin-left:auto;color:var(--color-text-3,#97a0af);font-variant-numeric:tabular-nums}
        .ms-foot{border-top:1px solid #eef1f5;padding:3px 2px 1px;margin-top:3px}
        .ms-clear{border:0;background:transparent;color:#165dff;padding:4px 6px;border-radius:6px;font-size:12px}
        .ms-clear:hover{background:#eef4ff}
        .items{flex:1;min-height:0;list-style:none;margin:0;padding:0 8px 8px;overflow:auto;overscroll-behavior:contain}
        .items>li+li{margin-top:3px}
        .issue{display:block;padding:7px 9px;border:1px solid transparent;border-radius:8px;text-decoration:none;color:inherit;overflow-wrap:anywhere}
        button.issue{width:100%;text-align:left;white-space:normal}
      :host([data-floating]){position:fixed;top:64px;bottom:24px;left:12px;width:min(294px,calc(100vw - 24px));z-index:20}
      :host([data-floating][data-collapsed]){top:auto;bottom:22px;width:auto;height:auto}
      :host([data-floating][data-collapsed]) .reopen{writing-mode:horizontal-tb;padding:6px 10px}
      .issue:hover,.issue[aria-current="page"]{background:#eef4ff;border-color:rgba(56,113,238,.30);box-shadow:inset 3px 0 #3871ee;font-weight:600}
        .number{font-weight:650;margin-right:5px}
        .issue-title{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
        .issue-meta{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px;align-items:center}
        .issue-status{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:500;line-height:1.5}
        .status-backlog{background:#f2f3f5;color:#4e5969}
        .status-todo{background:#e8f3ff;color:#165dff}
        .status-in_progress{background:#fff7e8;color:#d46b08}
        .status-done{background:#e8ffea;color:#00b42a}
        .status-canceled{background:#f2f3f5;color:#86909c;text-decoration:line-through}
        .status-unknown{background:#f2f3f5;color:#86909c}
        .issue-milestone{display:inline-flex;align-items:center;gap:3px;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.5;
          background:#f3efff;color:#7c3fdd}
        .issue-label{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.5;
          background:var(--label-bg,#eef1f5);color:var(--label-c,#526174)}
        .empty{margin:3px 6px;color:var(--color-text-2,#526174)}
        .reopen{display:block;width:100%;height:100%;padding:10px 0;border-width:0 1px 0 0;border-radius:0;
          writing-mode:vertical-rl;text-align:start;align-content:center}
        :focus-visible{outline:2px solid #3578e5;outline-offset:-2px}
        @media(max-width:1024px){
          :host,:host([data-collapsed]){flex:0 0 0;width:0}
          .panel,.reopen{position:fixed;left:12px;box-shadow:0 6px 24px #0002;border:1px solid var(--color-border-2,#e2e8f0);border-radius:9px}
          .panel{top:clamp(12px,10vh,80px);bottom:58px;width:min(310px,calc(100vw - 24px));height:auto}
          .reopen{bottom:16px;width:auto;height:auto;writing-mode:horizontal-tb;padding:6px 10px}
        }
      </style>
      <button type="button" class="reopen" aria-expanded="false" aria-controls="issue-directory">Issue 目录</button>
      <nav id="issue-directory" class="panel" aria-label="Issue 切换">
        <div class="top"><strong>Issue 目录 <span class="version">v${SCRIPT_VERSION}</span></strong><span class="top-right"><button type="button" class="refresh" title="重新拉取全仓 Issue">刷新</button><button type="button" class="close" aria-label="收起 Issue 目录">收起</button></span></div>
        <div class="meta" aria-live="polite"></div>
        <div class="filters">
          <div class="filter-tools"><input class="search" type="search" aria-label="按 Issue 编号或标题搜索" placeholder="搜索编号或标题">
            <button type="button" class="filter-toggle" aria-expanded="false" aria-controls="advanced-filters">筛选 ▾</button></div>
          <div class="dates" role="group" aria-label="快捷日期（本地自然日）">
            <select class="date-field" aria-label="日期筛选依据" title="按更新时间或创建时间筛选"><option value="updatedAt">更新</option><option value="createdAt">创建</option></select>
            ${[...presets].map(([k,v]) => `<button class="quick-date" type="button" data-preset="${k}" aria-pressed="false" title="${v}；再次点击取消">${v}</button>`).join('')}
            <button type="button" class="range-toggle" title="更多日期和自定义范围" aria-expanded="false" aria-controls="date-ranges">更多</button>
          </div>
          <div class="range-box" id="date-ranges" hidden>
            <div class="older-row">${[...olderPresets].map(([k,v]) => `<button class="quick-date" type="button" data-preset="${k}" aria-pressed="false">${v}</button>`).join('')}
              <select class="older-mode" aria-label="历史快捷日期范围"><option value="day">仅当天</option><option value="through">当天及更早</option></select></div>
            <div class="range-inputs"><label>开始日期<input class="range-start" type="date"></label><label>结束日期<input class="range-end" type="date"></label></div>
            <div class="range-actions"><button type="button" class="range-apply">应用范围</button><button type="button" class="range-clear">清除日期</button></div>
            <div class="range-error" role="alert" hidden></div>
          </div>
          <div class="range-summary" aria-live="polite" hidden></div>
          <div class="date-hint" hidden></div>
          <div class="advanced" id="advanced-filters" hidden>
            ${['status','milestone','label','people'].map(key => `<div class="filter-row ms" data-dd="${key}"></div>`).join('')}
          </div>
        </div>
        <ul class="items"></ul>
      </nav>`;

    const $ = (selector) => shadow.querySelector(selector);
    const panel = $('.panel');
    const reopen = $('.reopen');
    const close = $('.close');
    const refreshBtn = $('.refresh');
    const meta = $('.meta');
    const search = $('.search');
    const statusRoot = $('[data-dd="status"]');
    const milestoneRoot = $('[data-dd="milestone"]');
    const labelRoot = $('[data-dd="label"]');
    const peopleRoot = $('[data-dd="people"]');
    const itemsEl = $('.items');

    const advanced = $('.advanced'), toggle = $('.filter-toggle'), basis = $('.date-field'), dateHint = $('.date-hint');
    const chips = [...shadow.querySelectorAll('.quick-date')];
    const rangeToggle = $('.range-toggle'), rangeBox = $('.range-box'), rangeSummary = $('.range-summary');
    const startInput = $('.range-start'), endInput = $('.range-end'), rangeError = $('.range-error'), modeInput = $('.older-mode');
    function showRangeBox(open) {
      rangeBox.hidden = !open;
      rangeToggle.setAttribute('aria-expanded', String(open));
      rangeError.hidden = true;
      startInput.value = rangeStart; endInput.value = rangeEnd;
    }
    function clearDateOnly() {
      rangeStart = rangeEnd = ''; setStore(`${KEY}:range-start`, ''); setStore(`${KEY}:range-end`, '');
      showRangeBox(false); changeDate('', dateField); rangeToggle.focus();
    }
    rangeToggle.addEventListener('click', () => { activeDropdown?.close(); showRangeBox(rangeBox.hidden); });
    $('.range-clear').addEventListener('click', clearDateOnly);
    function applyRange() {
      const start = startInput.value, end = endInput.value;
      if (startInput.validity.badInput || endInput.validity.badInput || !customBounds(start,end)) {
        rangeError.textContent = start && end && start > end ? '开始日期不能晚于结束日期。' : '请至少填写一个有效的开始或结束日期。';
        rangeError.hidden = false; return;
      }
      rangeStart = start; rangeEnd = end;
      setStore(`${KEY}:range-start`, start); setStore(`${KEY}:range-end`, end);
      showRangeBox(false); changeDate('custom',dateField); rangeToggle.focus();
    }
    $('.range-apply').addEventListener('click', applyRange);
    rangeBox.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); showRangeBox(false); rangeToggle.focus(); }
      else if (e.key === 'Enter' && [startInput,endInput].includes(e.target)) { e.preventDefault(); applyRange(); }
    });
    modeInput.value = olderMode;
    modeInput.addEventListener('change', () => {
      olderMode = modeInput.value; setStore(`${KEY}:older-mode`,olderMode); render(route(location.pathname));
    });
    basis.value = dateField;
    toggle.addEventListener('click', () => {
      activeDropdown?.close();
      advanced.hidden = !advanced.hidden;
      toggle.setAttribute('aria-expanded', String(!advanced.hidden));
      render(route(location.pathname));
    });
    function changeDate(preset, field) {
      datePreset = preset; dateField = field;
      setStore(`${KEY}:date-preset`, preset); setStore(`${KEY}:date-field`, field);
      render(route(location.pathname));
    }
    basis.addEventListener('change', () => changeDate(datePreset, basis.value));
    for (const chip of chips) chip.addEventListener('click', () => {
      const next = chip.dataset.preset === datePreset ? '' : chip.dataset.preset;
      if (!olderPresets.has(chip.dataset.preset)) showRangeBox(false);
      changeDate(next, dateField);
    });
    search.value = query;
    if (dashboard) {
      refreshBtn.title = '重新读取当前面板已渲染的 Issue';
      search.placeholder = '搜索仓库、编号或标题';
      search.setAttribute('aria-label', search.placeholder);
    }

    function applyCollapse() {
      host.toggleAttribute('data-collapsed', collapsed);
      panel.hidden = collapsed;
      reopen.hidden = !collapsed;
      reopen.setAttribute('aria-expanded', String(!collapsed));
    }
    function setCollapsed(value) {
      collapsed = value;
      try { sessionStorage.setItem(collapseKey(), String(value)); } catch { /* Keep the current in-memory state. */ }
      applyCollapse();
    }
    applyCollapse();
    reopen.addEventListener('click', () => {
      setCollapsed(false);
      (search.disabled ? close : search).focus();
    });
    close.addEventListener('click', () => {
      setCollapsed(true);
      reopen.focus();
    });
    compact.addEventListener('change', () => {
      collapsed = initialCollapse();
      applyCollapse();
    }, { signal });
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && compact.matches && !search.value) {
        event.preventDefault();
        close.click();
      }
    });
    refreshBtn.addEventListener('click', () => void scan({ force: true }));

    function formatUpdated(timestamp) {
      if (!timestamp) return '';
      const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
      if (seconds < 5) return '刚刚更新';
      if (seconds < 60) return `${seconds} 秒前更新`;
      if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前更新`;
      return new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    }

    // Counts always come from the full repo snapshot, never the filtered subset.
    function optionCounts(items, keyOf, emptyValue) {
      const counts = new Map();
      for (const row of items) {
        const values = keyOf(row);
        if (!values.length) {
          counts.set(emptyValue, (counts.get(emptyValue) || 0) + 1);
          continue;
        }
        for (const value of new Set(values)) counts.set(value, (counts.get(value) || 0) + 1);
      }
      return counts;
    }

    // ---------------------------------------------------------------------------
    // Multi-select dropdown: checkboxes, click-outside to dismiss, selections are
    // OR-ed within one dimension. Counts render from the full repo snapshot.
    // ---------------------------------------------------------------------------

    let activeDropdown = null;
    function createMultiSelect(root, { title, allText, onChange }) {
      root.innerHTML = `
        <button type="button" class="ms-trigger" aria-haspopup="listbox" aria-expanded="false">
          <span class="ms-label"></span><span class="ms-more" hidden></span><span class="ms-chevron" aria-hidden="true"></span>
        </button>
        <div class="ms-panel" role="listbox" aria-multiselectable="true" hidden>
          <label class="ms-item ms-selectall"><input type="checkbox" class="ms-check ms-all"><span>全选</span></label>
          <div class="ms-list"></div>
          <div class="ms-foot"><button type="button" class="ms-clear" hidden>清空选择</button></div>
        </div>`;
      const trigger = root.querySelector('.ms-trigger');
      const panelEl = root.querySelector('.ms-panel');
      const listEl = root.querySelector('.ms-list');
      const labelEl = root.querySelector('.ms-label');
      const moreEl = root.querySelector('.ms-more');
      const allCheck = root.querySelector('.ms-all');
      const clearBtn = root.querySelector('.ms-clear');
      const values = new Set();
      let options = [];
      let optionsSignature = '';
      let open = false;

      // The synthetic "none" options (无标签/未分配/无里程碑) are excluded from 全选.
      const selectableOptions = () => options.filter((option) => option.value !== NO_LABEL);
      const nameOf = (value) => options.find((option) => option.value === value)?.label || value;
      function syncLabel() {
        if (!values.size) {
          labelEl.textContent = allText;
          moreEl.hidden = true;
        } else {
          const names = [...values].map(nameOf);
          labelEl.textContent = `${title}：${names.slice(0, 2).join('、')}`;
          if (names.length > 2) {
            moreEl.textContent = `+${names.length - 2}`;
            moreEl.hidden = false;
          } else {
            moreEl.hidden = true;
          }
        }
        trigger.classList.toggle('has-value', values.size > 0);
        trigger.setAttribute('aria-expanded', String(open));
        clearBtn.hidden = !values.size;
        syncAllCheck();
      }
      function syncAllCheck() {
        const selectable = selectableOptions();
        const picked = selectable.filter((option) => values.has(option.value)).length;
        allCheck.checked = selectable.length > 0 && picked === selectable.length;
        allCheck.indeterminate = picked > 0 && picked < selectable.length;
      }
      function setOpen(next) {
        open = next;
        panelEl.hidden = !open;
        trigger.classList.toggle('open', open);
        if (open) {
          rebuildList();
          if (activeDropdown && activeDropdown !== api) activeDropdown.close();
          activeDropdown = api;
          // Fixed positioning (the panel is clipped by the scroll container otherwise).
          const rect = trigger.getBoundingClientRect();
          const width = Math.min(Math.max(210, rect.width), window.innerWidth - 16);
          panelEl.style.width = `${width}px`;
          panelEl.style.minWidth = '0';
          panelEl.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
          let top = rect.bottom + 4;
          panelEl.style.visibility = 'hidden';
          panelEl.hidden = false;
          const height = panelEl.offsetHeight;
          if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 4);
          panelEl.style.top = `${top}px`;
          panelEl.style.visibility = '';
        } else if (activeDropdown === api) {
          activeDropdown = null;
        }
        syncLabel();
      }
      function rebuildList() {
        const fragment = document.createDocumentFragment();
        for (const option of options) {
          const row = document.createElement('label');
          row.className = 'ms-item';
          const check = document.createElement('input');
          check.type = 'checkbox';
          check.className = 'ms-check';
          check.checked = values.has(option.value);
          check.dataset.value = option.value;
          const text = document.createElement('span');
          text.textContent = option.label;
          const count = document.createElement('span');
          count.className = 'cnt';
          count.textContent = option.count;
          row.append(check, text, count);
          fragment.append(row);
        }
        listEl.replaceChildren(fragment);
      }

      trigger.addEventListener('click', () => setOpen(!open));
      panelEl.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          setOpen(false);
          trigger.focus();
        }
      });
      listEl.addEventListener('change', (event) => {
        const check = event.target.closest?.('.ms-check');
        if (!check) return;
        const { value } = check.dataset;
        if (check.checked) values.add(value); else values.delete(value);
        syncLabel();
        onChange([...values]);
      });
      allCheck.addEventListener('click', () => {
        // Checked state is post-toggle at click time.
        if (allCheck.checked) {
          for (const option of selectableOptions()) values.add(option.value);
        } else {
          for (const option of selectableOptions()) values.delete(option.value);
        }
        if (open) rebuildList();
        syncLabel();
        onChange([...values]);
      });
      clearBtn.addEventListener('click', () => {
        values.clear();
        listEl.querySelectorAll('.ms-check').forEach((check) => { check.checked = false; });
        syncLabel();
        onChange([...values]);
      });
      document.addEventListener('mousedown', (event) => {
        if (!open) return;
        const path = event.composedPath ? event.composedPath() : [];
        if (!path.includes(root)) setOpen(false);
      }, { signal });

      const api = {
        setOptions(next) {
          const signature = JSON.stringify(next);
          if (signature === optionsSignature) return;
          optionsSignature = signature;
          options = next;
          let pruned = false;
          for (const value of [...values]) {
            if (!dashboard && snapshot && !options.some((option) => option.value === value)) { values.delete(value); pruned = true; }
          }
          rebuildList();
          syncLabel();
          if (pruned) onChange([...values]);
        },
        setValues(next) {
          values.clear();
          for (const value of next) values.add(value);
          if (open) rebuildList();
          syncLabel();
        },      getValues: () => new Set(values),
        clear() {
          values.clear();
          listEl.querySelectorAll('.ms-check').forEach((check) => { check.checked = false; });
          syncLabel();
        },
        close: () => setOpen(false),
      };
      syncLabel();
      return api;
    }

    const persistSet = (key, values) => setStore(key, JSON.stringify([...values]));
    const statusDD = createMultiSelect(statusRoot, {
      title: '状态', allText: '全部状态',
      onChange: (values) => { statusSet = new Set(values); persistSet(FILTER_KEYS.status, values); render(route(location.pathname)); },
    });
    const milestoneDD = createMultiSelect(milestoneRoot, {
      title: '里程碑', allText: '全部里程碑',
      onChange: (values) => { milestoneSet = new Set(values); persistSet(FILTER_KEYS.milestone, values); render(route(location.pathname)); },
    });
    const labelDD = createMultiSelect(labelRoot, {
      title: '标签', allText: '全部标签',
      onChange: (values) => { labelSet = new Set(values); persistSet(FILTER_KEYS.label, values); render(route(location.pathname)); },
    });
    const peopleDD = createMultiSelect(peopleRoot, {
      title: '负责人', allText: '全部负责人',
      onChange: (values) => { peopleSet = new Set(values); persistSet(FILTER_KEYS.people, values); render(route(location.pathname)); },
    });
    statusDD.setValues([...statusSet]);
    milestoneDD.setValues([...milestoneSet]);
    labelDD.setValues([...labelSet]);
    peopleDD.setValues([...peopleSet]);

    // ---------------------------------------------------------------------------
    // SPA navigation: clicking the directory must only swap the right-hand
    // content, never reload the page (which would rebuild the directory too).
    // ---------------------------------------------------------------------------

    function resolveInternalUrl(href) {
      if (!href) return null;
      try {
        const url = new URL(href, document.baseURI);
        return url.origin === location.origin ? url : null;
      } catch { return null; }
    }
    function replayRouterLink(anchor) {
      // Let delegated SPA handlers see a normal, uncanceled click. Cancel only
      // the browser default at the end of bubbling, not during capture.
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, button: 0 });
      let claimed = false, guarded = false;
      const guard = event => {
        if (event !== click || (event.currentTarget !== window && !event.cancelBubble)) return;
        claimed = event.defaultPrevented;
        guarded = true;
        event.preventDefault();
      };
      const chain = [];
      for (let node = anchor; node; node = node.parentNode) chain.push(node);
      chain.push(window);
      for (const node of chain) node.addEventListener('click', guard);
      try { anchor.dispatchEvent(click); }
      finally { for (const node of chain) node.removeEventListener('click', guard); }
      return guarded ? claimed : click.defaultPrevented;
    }
    function spaNavigate(href, source) {
      const target = resolveInternalUrl(href);
      const dest = target && route(target.pathname);
      if (!isCurrent() || dest?.type !== 'issue' || (!dashboard && dest.repoPath !== REPO_PATH)) return;
      const start = location.href;
      if (start === target.href) return;
      const real = source?.tagName === 'A' && source.isConnected && source.href === target.href ? source :
        Array.from((main || document).querySelectorAll('a[href]')).find(a => a.href === target.href);
      if (real && !real.hasAttribute('download') && (!real.target || real.target === '_self') &&
          replayRouterLink(real)) return; // The site owns this navigation, including async renders or drawers.
      if (!isCurrent() || location.href !== start) return;

      // Completed issues can be absent from the native list. Emit one history
      // transition; never infer failure from DOM size, timing or the issue status.
      const prev = history.state;
      const state = Number.isInteger(prev?.idx)
        ? { idx: prev.idx + 1, key: Math.random().toString(36).slice(2, 10), usr: null }
        : null;
      history.pushState(state, '', target.href);
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }
    function isPlainLeftClick(event) {
      return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    }

    function readDashboard() {
      const rows = 'tr,[role="row"],[data-row-key],[data-issue-id],[class*="issue-row" i],[class*="issueRow"]';
      const byKey = new Map(), targets = new Map();
      const rowSet = new Set();
      const text = el => normalize(el?.textContent);
      const usable = el => !el.closest('[hidden],[aria-hidden="true"],nav,aside,header') &&
        (!el.checkVisibility || el.checkVisibility());
      function add(row, target, info, href) {
        const cells = Array.from(row?.querySelectorAll('td,[role="cell"],[role="gridcell"]') || []);
        const table = row?.closest('table,[role="grid"],[role="table"]');
        const cols = Array.from(table?.querySelectorAll('thead th,[role="columnheader"]') || [], text);
        const cell = re => cells[cols.findIndex(c => re.test(c))];
        const titleCell = cell(/标题|主题|^title$|^issue$|^summary$/i) || row?.querySelector('[data-issue-title],[class*="issue-title" i],[class*="issueTitle"]');
        const rowText = text(row);
        const id = info?.id || (rowText.match(/(?:^|\s)#(\d+)\b/) || [])[1] || '';
        const repo = info?.repoPath || text(cell(/仓库|repository|^repo$/i));
        const candidate = text(titleCell) || (target !== row && (text(target) || target.getAttribute('title') || target.getAttribute('aria-label'))) || rowText;
        const title = normalize(candidate).replace(/^#\d+\s*[:·-]?\s*/, '') || normalize(rowText) || (id && `Issue #${id}`);
        if (!title || (!href && !titleCell && !id)) return;
        const key = href ? `${repo}#${id}` : JSON.stringify([repo, row?.getAttribute('data-row-key') || row?.getAttribute('data-issue-id'), id, title]);
        if (byKey.has(key)) return;
        const status = text(cell(/状态|^status$/i)).toLowerCase().replace(/[ -]+/g, '_');
        const pieces = el => {
          if (!el) return [];
          const chips = Array.from(el.querySelectorAll('[class*="tag-content"],[data-label-name],img[alt]'),
            e => normalize(e.getAttribute('data-label-name') || e.getAttribute('alt') || text(e))).filter(Boolean);
          return (chips.length ? [...new Set(chips)] : text(el).split(/[,，、]/).map(normalize)).filter(x => x && !/^[-—]$/.test(x));
        };
        const milestone = pieces(cell(/里程碑|milestone/i))[0];
        const updatedAt = timeFromCell(cell(/更新(?:时间|日期)?|修改(?:时间|日期)?|\b(?:updated|modified)\b/i));
        const createdAt = timeFromCell(cell(/创建(?:时间|日期)?|建立(?:时间|日期)?|\bcreated\b/i));
        byKey.set(key, { key, id, repo, href, title, status, createdAt, updatedAt, milestone: milestone ? {id: milestone, title: milestone} : null,
          labels: pieces(cell(/标签|labels?/i)).map(name => ({name})), assignees: pieces(cell(/负责人|经办人|assignees?/i)).map(name => ({name})) });
        targets.set(key, target);
      }
      for (const anchor of main.querySelectorAll('a[href]')) {
        const url = resolveInternalUrl(anchor.getAttribute('href'));
        if (!url || !usable(anchor)) continue;
        const parsed = route(url.pathname);
        if (parsed.type !== 'issue') continue;
        const row = anchor.closest(rows);
        if (row) rowSet.add(row);
        add(row, anchor, parsed, url.pathname + url.search + url.hash);
      }
      // Some table views use clickable title cells rather than anchor URLs. Replay
      // the original cell click instead of guessing a path from a non-unique number.
      for (const row of main.querySelectorAll(rows)) {
        if (rowSet.has(row) || row.closest('thead') || row.querySelector('th,[role="columnheader"]') || !usable(row)) continue;
        const title = row.querySelector('[data-issue-title],[class*="issue-title" i],[class*="issueTitle"]');
        const cols = [...(row.closest('table,[role="grid"],[role="table"]')?.querySelectorAll('thead th,[role="columnheader"]') || [])];
        const index = cols.findIndex(c => /标题|主题|^title$|^issue$|^summary$/i.test(text(c)));
        const titleCell = title || row.querySelectorAll('td,[role="cell"],[role="gridcell"]')[index];
        const target = titleCell?.querySelector('a,button,[role="link"],[role="button"]') || titleCell?.firstElementChild || titleCell || row;
        add(row, target, null, null);
      }
      rowTargets = targets;
      const items = [...byKey.values()];
      const signature = JSON.stringify(items);
      if (signature !== dashboardSignature) {
        dashboardSignature = signature;
        snapshot = {items, total: items.length, fetchedAt: Date.now()};
        renderKey = '';
      }
      // Do not show unavailable filters as if they reflected actual issue data.
      for (const [root, present] of [[statusRoot, items.some(i => i.status)], [labelRoot, items.some(i => i.labels.length)],
        [peopleRoot, items.some(i => i.assignees.length)], [milestoneRoot, items.some(i => i.milestone)]]) {
        root.closest('.filter-row').hidden = !present;
      }
    }

    function render(current) {
      if (signal.aborted || current.scope !== scope) return;
      const all = snapshot?.items || [];
      const tokens = normalize(query).toLowerCase().split(' ').filter(Boolean);
      const now = new Date(), range = timeRange(datePreset, now);
      renderedDay = now.toDateString();
      const count = [statusSet,milestoneSet,labelSet,peopleSet].filter(set => set.size).length;
      toggle.textContent = `筛选${count ? ` · ${count}` : ''} ${advanced.hidden ? '▾' : '▴'}`;
      toggle.classList.toggle('has-value', count > 0);
      const missing = all.filter(item => !Number.isFinite(item[dateField])).length;
      const unavailable = all.length > 0 && missing === all.length;
      for (const btn of chips) {
        btn.setAttribute('aria-pressed', String(datePreset === btn.dataset.preset));
        btn.disabled = unavailable && !datePreset;
      }
      const historical = olderPresets.has(datePreset), extraDate = historical || datePreset === 'custom';
      rangeToggle.disabled = unavailable && !datePreset;
      rangeToggle.classList.toggle('has-value', extraDate);
      rangeSummary.hidden = !extraDate;
      const fieldLabel = dateField === 'updatedAt' ? '更新' : '创建';
      if (extraDate) {
        const fmt = n => { const dt = new Date(n); return [dt.getFullYear(), String(dt.getMonth()+1).padStart(2,'0'), String(dt.getDate()).padStart(2,'0')].join('-'); };
        const summary = historical ? `${olderPresets.get(datePreset)} · ${fmt(range[1]-1)}${olderMode === 'through' ? '及更早' : ' 当天'}` :
          rangeStart && rangeEnd ? `${rangeStart} 至 ${rangeEnd}` : rangeStart ? `${rangeStart} 起` : `截至 ${rangeEnd}`;
        rangeSummary.textContent = `${fieldLabel}：${summary}`;
      }
      dateHint.hidden = !unavailable && !(datePreset && missing > 0);
      const fieldName = dateField === 'updatedAt' ? '更新时间' : '创建时间';
      dateHint.textContent = dateHint.hidden ? '' : unavailable ? (dashboard ? `当前视图未读到${fieldName}，请在表格中显示该列。` : `当前数据未提供${fieldName}。`) : `${missing} 条缺少${fieldName}，未计入日期结果。`;
      const isFiltered = !!range || tokens.length > 0 || statusSet.size > 0 || milestoneSet.size > 0 ||
        labelSet.size > 0 || peopleSet.size > 0;

      const filtered = all.filter((item) => {
        if (range && (!Number.isFinite(item[dateField]) || item[dateField] < range[0] || item[dateField] >= range[1])) return false;
        // OR within a dimension, AND across dimensions.
        if (statusSet.size && !statusSet.has(item.status)) return false;
        if (milestoneSet.size) {
          const hit = (item.milestone && milestoneSet.has(item.milestone.id)) ||
            (milestoneSet.has(NO_MILESTONE) && !item.milestone);
          if (!hit) return false;
        }
        if (labelSet.size) {
          const hit = item.labels.some((label) => labelSet.has(label.name)) ||
            (labelSet.has(NO_LABEL) && item.labels.length === 0);
          if (!hit) return false;
        }
        if (peopleSet.size) {
          const hit = item.assignees.some((person) => peopleSet.has(person.name)) ||
            (peopleSet.has(UNASSIGNED) && item.assignees.length === 0);
          if (!hit) return false;
        }
        if (tokens.length) {
          const text = `#${item.id} ${item.title} ${item.repo || ''}`.toLowerCase();
          if (!tokens.every((token) => text.includes(token))) return false;
        }
        return true;
      });
      if (!dashboard) filtered.sort((a, b) => Number(a.id) - Number(b.id));

      // Options and counts always reflect the full repo snapshot.
      const statusCounts = optionCounts(all, row => row.status ? [row.status] : [], '');
      const statuses = [...STATUS_TABS, ...[...statusCounts.keys()].filter(s => s && !KNOWN_STATUSES.has(s)).map(s => [s, s])];
      statusDD.setOptions(statuses.map(([value, label]) => ({
        value, label, count: statusCounts.get(value) || 0,
      })));
      // Milestone universe: the ListMilestones catalogue plus any milestone seen
      // on an issue (covers timestamps where the catalogue call is unavailable).
      const msCounts = optionCounts(all, (row) => (row.milestone ? [row.milestone.id] : []), NO_MILESTONE);
      const msTitle = new Map();
      for (const m of snapshot?.milestones || []) msTitle.set(m.id, m.title);
      for (const row of all) if (row.milestone) msTitle.set(row.milestone.id, row.milestone.title);
      milestoneDD.setOptions([...msCounts]
        .filter(([value]) => value !== NO_MILESTONE)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([value, count]) => ({ value, label: msTitle.get(value) || value, count }))
        .concat([{ value: NO_MILESTONE, label: '无里程碑', count: msCounts.get(NO_MILESTONE) || 0 }]));
      const labelCounts = optionCounts(all, (row) => row.labels.map((label) => label.name), NO_LABEL);
      labelDD.setOptions([...labelCounts]
        .filter(([value]) => value !== NO_LABEL)
        .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
        .map(([value, count]) => ({ value, label: value, count }))
        .concat([{ value: NO_LABEL, label: '无标签', count: labelCounts.get(NO_LABEL) || 0 }]));
      const peopleCounts = optionCounts(all, (row) => row.assignees.map((person) => person.name), UNASSIGNED);
      peopleDD.setOptions([...peopleCounts]
        .filter(([value]) => value !== UNASSIGNED)
        .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
        .map(([value, count]) => ({ value, label: value, count }))
        .concat([{ value: UNASSIGNED, label: '未分配', count: peopleCounts.get(UNASSIGNED) || 0 }]));
      refreshBtn.disabled = loading;
      search.disabled = !all.length;

      const parts = [];
      parts.push(dashboard ? 'Dashboard · 当前视图已渲染' : REPO_PATH);
      if (snapshot) {
        parts.push(`${snapshot.total ?? all.length} 条`);
        if (!dashboard) parts.push(loading ? '更新中…' : formatUpdated(snapshot.fetchedAt));
      } else {
        parts.push(loading ? '正在拉取全仓 Issue…' : '尚未加载');
      }
      if (loadError) parts.push(snapshot ? '更新失败·展示缓存' : '加载失败·点刷新重试');
      meta.replaceChildren();
      const metaText = document.createElement('span');
      metaText.textContent = parts.join(' · ');
      meta.append(metaText);
      if (isFiltered) {
        const badge = document.createElement('span');
        badge.className = 'filter-badge';
        const badgeText = document.createElement('span');
        badgeText.textContent = `筛出 ${filtered.length}`;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'badge-x';
        x.title = '清空所有筛选';
        x.textContent = '×';
        x.addEventListener('click', clearAllFilters);
        badge.append(badgeText, x);
        meta.append(badge);
      }

      const cacheKey = JSON.stringify([current.type, current.id, snapshot?.fetchedAt, loading, loadError,
        query, dateField, datePreset, [...statusSet].sort(), [...milestoneSet].sort(), [...labelSet].sort(), [...peopleSet].sort(),
        filtered.map(i => i.key || i.id)]);
      if (cacheKey === renderKey) return;
      renderKey = cacheKey;

      const previousScroll = itemsEl.scrollTop;
      const fragment = document.createDocumentFragment();
      let activeLink;
      for (const item of filtered) {
        if (!dashboard && !/^\d+$/.test(item.id)) continue;
        const li = document.createElement('li');
        const rowOnly = dashboard && !item.href;
        const link = document.createElement(rowOnly ? 'button' : 'a');
        const titleLine = document.createElement('span');
        const number = document.createElement('span');
        link.className = 'issue';
        if (rowOnly) link.type = 'button';
        else link.href = dashboard ? item.href : `${LIST}/${item.id}`;
        link.title = [item.repo, item.id && `#${item.id}`, item.title].filter(Boolean).join(' · ');
        titleLine.className = 'issue-title';
        number.className = 'number';
        number.textContent = [item.repo, item.id && `#${item.id}`].filter(Boolean).join(' · ');
        titleLine.append(number, item.title);
        link.append(titleLine);
        // Client-side navigation: swap only the page content, keep the directory.
        link.addEventListener('click', (event) => {
          if (!isPlainLeftClick(event) || event.defaultPrevented) return; // let the browser open a new tab etc.
          event.preventDefault();
          const source = dashboard ? rowTargets.get(item.key) : null;
          if (rowOnly) {
            if (isCurrent() && source?.isConnected) source.click(); // native drawer without a URL
            return;
          }
          spaNavigate(link.href, source);
        });

        // Every item always carries its status badge and labels.
        const metaRow = document.createElement('span');
        metaRow.className = 'issue-meta';
        const badge = document.createElement('span');
        const known = KNOWN_STATUSES.has(item.status);
        badge.className = `issue-status status-${known ? item.status : 'unknown'}`;
        badge.textContent = STATUS_LABEL.get(item.status) || (item.status ? item.status : '未知状态');
        if (!dashboard || item.status) metaRow.append(badge);
        if (item.milestone) {
          const ms = document.createElement('span');
          ms.className = 'issue-milestone';
          ms.textContent = `🏁 ${item.milestone.title}`;
          metaRow.append(ms);
        }
        for (const label of item.labels) {
          const chip = document.createElement('span');
          chip.className = 'issue-label';
          chip.textContent = label.name;
          if (label.color) {
            // Label colors range from deep purple to near-yellow; use a tinted
            // background and pick dark/light text from the color's luminance.
            const rgb = hexToRgb(label.color);
            if (rgb) {
              chip.style.background = `rgba(${rgb.r},${rgb.g},${rgb.b},.14)`;
              chip.style.color = relativeLuminance(rgb) > 0.62 ? '#4e5969' : label.color;
            }
          }
          metaRow.append(chip);
        }
        link.append(metaRow);

        li.append(link);
        if (!dashboard && current.id === item.id) {
          link.setAttribute('aria-current', 'page');
          activeLink = link;
        }
        fragment.append(li);
      }
      if (!filtered.length) {
        const empty = document.createElement('li');
        empty.className = 'empty';
        empty.textContent = all.length
          ? '没有匹配的 Issue'
          : (loading ? '正在加载…' : dashboard ? '当前视图尚未识别到 Issue。列表加载或翻页后会自动更新。' : snapshot ? '这个仓库还没有 Issue' : '全仓 Issue 加载失败，点右上角「刷新」重试');
        fragment.append(empty);
      }
      itemsEl.replaceChildren(fragment);
      itemsEl.scrollTop = previousScroll;
      if (activeLink && !collapsed) {
        const bounds = itemsEl.getBoundingClientRect();
        const row = activeLink.getBoundingClientRect();
        if (row.top < bounds.top) itemsEl.scrollTop -= bounds.top - row.top;
        else if (row.bottom > bounds.bottom) itemsEl.scrollTop += row.bottom - bounds.bottom;
      }
    }

    function clearAllFilters() {
      search.value = query = '';
      rangeStart = rangeEnd = ''; setStore(`${KEY}:range-start`,''); setStore(`${KEY}:range-end`,''); showRangeBox(false);
      datePreset = ''; setStore(`${KEY}:date-preset`, '');
      statusSet = new Set();
      milestoneSet = new Set();
      labelSet = new Set();
      peopleSet = new Set();
      statusDD.clear();
      milestoneDD.clear();
      labelDD.clear();
      peopleDD.clear();
      for (const key of Object.values(FILTER_KEYS)) setStore(key, key === FILTER_KEYS.query ? '' : '[]');
      render(route(location.pathname));
    }
    search.addEventListener('input', () => {
      query = search.value;
      setStore(FILTER_KEYS.query, query);
      render(route(location.pathname));
    });

    // ---------------------------------------------------------------------------
    // SPA mount + navigation detection (no History API patching)
    // ---------------------------------------------------------------------------

    const getRoot = () => document.querySelector(MAIN) || document.querySelector('main, [role="main"]') || (dashboard ? document.body : null);
    let observer = null;
    function sync() {
      if (!isCurrent()) return;
      const current = route(location.pathname);
      const root = getRoot();
      if (root !== main) {
        observer?.disconnect();
        main = root;
        if (main && current.type !== 'other') {
          observer = new MutationObserver(schedule);
          observer.observe(main, { subtree: true, childList: true, characterData: true, attributes: true,
            attributeFilter: ['href', 'aria-current', 'hidden', 'datetime', 'title', 'data-timestamp'] });
        }
      }
      lastLocation = `${location.pathname}${location.search}`;
      if (!main?.parentElement || current.type === 'other') {
        if (mounted) host.remove();
        observer?.disconnect();
        observer = null;
        main = null;
        mounted = false;
        return;
      }
      if (main === document.body) {
        if (host.parentNode !== main) main.append(host);
      } else if (host.nextElementSibling !== main) main.before(host);
      if (dashboard) {
        const style = getComputedStyle(host.parentElement);
        host.toggleAttribute('data-floating', main === document.body || !style.display.includes('flex') || !style.flexDirection.startsWith('row'));
      }
      mounted = true;

      // One repo-wide feed for every page; a refresh on a detail page still
      // pulls the latest full issue list instead of depending on a visited view.
      if (dashboard) readDashboard();
      else if (!snapshot || Date.now() - (snapshot.fetchedAt || 0) >= REFRESH_MS) void scan();
      else if (!refreshTimer) scheduleRefresh();
      render(current);
    }

    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(sync, 100);
    }

    const removeWriteWatcher = dashboard ? () => {} : installWriteWatcher();
    return {
      scope,
      check() {
        if (`${location.pathname}${location.search}` !== lastLocation ||
            main !== getRoot() ||
            (mounted && !host.isConnected) || (datePreset && renderedDay !== new Date().toDateString())) sync();
      },
      dispose() {
        inflightToken++;
        controller.abort();
        clearTimeout(timer);
        clearTimeout(mutationTimer);
        clearTimeout(refreshTimer);
        observer?.disconnect();
        removeWriteWatcher();
        host.remove();
      },
    };
  }
})();
