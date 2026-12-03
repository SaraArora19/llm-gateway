/* LLM Gateway admin UI. Vanilla JS, no dependencies.
 *
 * Security rules for this file:
 *  - Every dynamic value reaches the DOM via textContent / DOM APIs; never innerHTML.
 *  - The admin token lives only in the `adminToken` variable of this closure:
 *    never in storage, cookies, the URL, the DOM or the console.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------- state
  let adminToken = null;          // memory only
  const createdKeys = new Map();  // raw gw_ key -> key id, for keys created in this tab
  let lastCreated = null;         // {raw, id, name} of the most recent key, for "Use in playground"
  let keysCache = [];             // last GET /admin/keys result
  let keysSignature = '';         // ids+names of keysCache, to avoid rebuilding unchanged <select>s
  let logsCache = [];             // last GET /admin/logs result
  let currentTab = 'keys';
  let usageDays = 30;

  // Auto-refresh (Keys, Usage, Log): every 10s, only while the browser tab is visible.
  const REFRESH_MS = 10000;
  const AUTO_REFRESH_TABS = new Set(['keys', 'usage', 'logs']);
  let autoRefresh = true;
  let refreshTimer = null;
  let refreshing = false;
  let lastUpdated = null;
  let refreshFailing = false;

  // Mirrors the server's reservation (app/budget.py + app/config.py defaults):
  // ceil(code points / 4) + 4 per message + PROMPT_OVERHEAD_TOKENS + min(max_tokens, DEFAULT_MAX_TOKENS).
  const PROMPT_OVERHEAD_TOKENS = 100;
  const MAX_TOKENS_CEILING = 512;

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- DOM helpers (textContent only)
  function el(tag, opts = {}, children = []) {
    const node = document.createElement(tag);
    if (opts.className) node.className = opts.className;
    if (opts.text !== undefined && opts.text !== null) node.textContent = String(opts.text);
    if (opts.title) node.title = String(opts.title);
    for (const child of children) if (child) node.append(child);
    return node;
  }
  const td = (text, className) => el('td', { text, className, title: text });

  function showError(node, message) {
    node.textContent = message;
    node.hidden = !message;
  }

  // ---------------------------------------------------------------- toasts
  function toast(message, kind = 'info') {
    const box = $('toasts');
    const t = el('div', { className: `toast toast-${kind}`, text: message });
    t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    box.append(t);
    while (box.children.length > 4) box.firstElementChild.remove();
    setTimeout(() => {
      t.classList.add('toast-out');
      setTimeout(() => t.remove(), 250);
    }, kind === 'error' ? 6000 : 3500);
  }

  // ---------------------------------------------------------------- formatting
  const intFmt = new Intl.NumberFormat('en-IN');
  const fmtInt = (n) => intFmt.format(Number(n) || 0);
  function fmtINR(n) {
    const v = Number(n) || 0;
    const digits = v === 0 ? 2 : v < 0.01 ? 6 : v < 1 ? 4 : 2;
    return '₹' + v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  const fmtINRExact = (n) => '₹' + (Number(n) || 0).toFixed(6);  // the DB stores 6 decimals
  const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const fmtClock = (d) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const fmtDate = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  // Server days are UTC dates ('2026-12-03'); format them in UTC so the label never shifts a day.
  const fmtDay = (isoDate, short = false) => new Date(isoDate + 'T00:00:00Z').toLocaleDateString(undefined,
    short ? { month: 'short', day: 'numeric', timeZone: 'UTC' } : { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });

  const STATUS_BADGE = {
    ok: 'badge-ok', mock_fallback: 'badge-warn', rejected_budget: 'badge-bad',
    provider_error: 'badge-bad', error: 'badge-bad', cancelled: '',
  };
  const PROVIDER_BADGE = { groq: 'badge-groq', mock: 'badge-mock' };
  const badge = (text, cls) => el('span', { className: 'badge' + (cls ? ' ' + cls : ''), text });

  // ---------------------------------------------------------------- API
  class ApiError extends Error {
    constructor(status, body) {
      const msg = (body && body.error && body.error.message) || `HTTP ${status}`;
      super(msg);
      this.status = status;
      this.body = body;
    }
  }

  async function request(path, { method = 'GET', body, bearer } = {}) {
    const headers = { Authorization: 'Bearer ' + bearer };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(path, {
        method, headers, cache: 'no-store', credentials: 'omit',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new ApiError(0, { error: { message: 'Network error: could not reach the gateway.' } });
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* non-JSON body */ }
    if (!res.ok) throw new ApiError(res.status, data);
    return { data, res };
  }

  // Admin calls: a 401 after sign-in means the token is no longer valid -> back to login.
  async function admin(path, opts = {}) {
    try {
      return (await request(path, { ...opts, bearer: adminToken })).data;
    } catch (e) {
      if (e.status === 401 && adminToken !== null) signOut('The admin token was rejected (401). Sign in again.');
      throw e;
    }
  }

  // ---------------------------------------------------------------- sorting
  const sortState = {
    keys: { key: 'created_at', dir: 'desc' },
    logs: { key: 'created_at', dir: 'desc' },
  };
  const SORT_FIELDS = {
    keys: {
      name: (k) => k.name,
      prefix: (k) => k.prefix,
      usage: (k) => (k.token_cap > 0 ? k.tokens_used / k.token_cap : (k.tokens_used > 0 ? Infinity : 0)),
      created_at: (k) => Date.parse(k.created_at),
    },
    logs: {
      created_at: (r) => Date.parse(r.created_at),
      key: (r) => r.key_name,
      model: (r) => r.model || '',
      provider: (r) => r.provider || '',
      status: (r) => r.status,
      latency: (r) => r.latency_ms,
      tokens: (r) => r.tokens_in + r.tokens_out,
      cost: (r) => r.cost_inr,
    },
  };

  function sortRows(table, rows) {
    const { key, dir } = sortState[table];
    const get = SORT_FIELDS[table][key];
    const sign = dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = get(a), y = get(b);
      const c = typeof x === 'string' && typeof y === 'string'
        ? x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true })
        : (x < y ? -1 : x > y ? 1 : 0);
      return c * sign;
    });
  }

  function paintSortHeaders(table) {
    for (const btn of document.querySelectorAll(`button.sort[data-table="${table}"]`)) {
      const th = btn.closest('th');
      const active = btn.dataset.sort === sortState[table].key;
      th.setAttribute('aria-sort', active ? (sortState[table].dir === 'asc' ? 'ascending' : 'descending') : 'none');
    }
  }

  function onSortClick(ev) {
    const btn = ev.currentTarget;
    const table = btn.dataset.table;
    const key = btn.dataset.sort;
    const state = sortState[table];
    if (state.key === key) {
      state.dir = state.dir === 'asc' ? 'desc' : 'asc';
    } else {
      state.key = key;
      // Text columns start A→Z; numbers and dates start largest/newest first.
      const textColumns = ['name', 'prefix', 'key', 'model', 'provider', 'status'];
      state.dir = textColumns.includes(key) ? 'asc' : 'desc';
    }
    paintSortHeaders(table);
    if (table === 'keys') renderKeys(); else renderLogs();
  }

  // ---------------------------------------------------------------- login / tabs
  async function onLogin(ev) {
    ev.preventDefault();
    const input = $('login-token');
    const token = input.value.trim();
    const button = $('login-submit');
    showError($('login-error'), '');
    if (!token) return;
    button.disabled = true;
    try {
      const { data } = await request('/admin/keys', { bearer: token });
      adminToken = token;
      input.value = '';
      setKeys(data.keys);
      $('view-login').hidden = true;
      $('topbar').hidden = false;
      toast('Signed in.', 'success');
      switchTab('keys');
    } catch (e) {
      showError($('login-error'), e.status === 401
        ? 'Invalid admin token (401). Check the ADMIN_TOKEN configured on the server.'
        : `Sign-in failed: ${e.message}`);
      input.select();
    } finally {
      button.disabled = false;
    }
  }

  function signOut(message = '') {
    adminToken = null;
    createdKeys.clear();
    lastCreated = null;
    keysCache = [];
    keysSignature = '';
    logsCache = [];
    lastUpdated = null;
    refreshFailing = false;
    stopTimer();
    Charts.hideTip();
    $('keys-body').replaceChildren();
    $('logs-body').replaceChildren();
    $('keys-search').value = '';
    $('new-key').hidden = true;
    $('new-key-value').textContent = '';
    $('play-key').value = '';
    $('play-key').type = 'password';
    $('play-key-toggle').textContent = 'Show';
    $('play-key-hint').textContent = 'Paste a gw_ key, or create one under Keys and choose “Use in playground”.';
    $('play-reply').textContent = '';
    $('play-estimate').textContent = '';
    $('play-ok').hidden = true;
    $('play-err').hidden = true;
    $('play-idle').hidden = false;
    $('topbar').hidden = true;
    for (const v of document.querySelectorAll('.view')) v.hidden = true;
    $('view-login').hidden = false;
    showError($('login-error'), message);
    $('login-token').focus();
  }

  const views = {};  // tab name -> { load(), refresh() }

  function switchTab(name) {
    currentTab = name;
    Charts.hideTip();
    for (const btn of document.querySelectorAll('.tab')) {
      if (btn.dataset.tab === name) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== 'view-' + name;
    $('refresh-box').hidden = !AUTO_REFRESH_TABS.has(name);
    if (views[name] && views[name].load) views[name].load();
    scheduleRefresh();
  }

  // ---------------------------------------------------------------- auto-refresh
  function stopTimer() {
    if (refreshTimer !== null) clearInterval(refreshTimer);
    refreshTimer = null;
  }

  function scheduleRefresh() {
    stopTimer();
    if (adminToken !== null && autoRefresh && AUTO_REFRESH_TABS.has(currentTab) && document.visibilityState === 'visible') {
      refreshTimer = setInterval(() => runRefresh(true), REFRESH_MS);
    }
    paintRefreshStatus();
  }

  function paintRefreshStatus() {
    const when = lastUpdated ? `Updated ${fmtClock(lastUpdated)}` : '';
    const mode = autoRefresh ? 'auto-refresh every 10s' : 'auto-refresh paused';
    $('refresh-status').textContent = when ? `${when} · ${mode}` : mode;
    $('refresh-toggle').textContent = autoRefresh ? 'Pause' : 'Resume';
    $('refresh-toggle').setAttribute('aria-pressed', String(!autoRefresh));
  }

  // Runs the current view's refresh(); `quiet` = from the timer (toast only on the first failure).
  // A user-triggered refresh that arrives while one is in flight is queued, not dropped.
  let refreshQueued = false;
  async function runRefresh(quiet) {
    const view = views[currentTab];
    if (!view || !view.refresh || adminToken === null) return;
    if (refreshing) {
      if (!quiet) refreshQueued = true;
      return;
    }
    refreshing = true;
    try {
      await view.refresh();
      lastUpdated = new Date();
      if (refreshFailing) toast('Connection restored.', 'success');
      refreshFailing = false;
    } catch (e) {
      if (e.status !== 401 && (!quiet || !refreshFailing)) toast(`Could not refresh: ${e.message}`, 'error');
      refreshFailing = true;
    } finally {
      refreshing = false;
      paintRefreshStatus();
      if (refreshQueued) {
        refreshQueued = false;
        runRefresh(false);
      }
    }
  }

  function onToggleRefresh() {
    autoRefresh = !autoRefresh;
    if (autoRefresh) runRefresh(false);
    scheduleRefresh();
  }

  function onVisibilityChange() {
    // Hidden tab: stop polling. Visible again: catch up once, then resume the interval.
    if (document.visibilityState === 'visible' && autoRefresh && AUTO_REFRESH_TABS.has(currentTab)) runRefresh(true);
    scheduleRefresh();
  }

  // ---------------------------------------------------------------- shared: key list + selects
  function setKeys(keys) {
    keysCache = keys;
    const sig = keys.map((k) => k.id + '\u0000' + k.name).join('\u0001');
    // Rebuild the key dropdowns only when the key list changed, so a refresh
    // never closes a dropdown the user has open.
    if (sig !== keysSignature) {
      keysSignature = sig;
      fillKeySelect($('usage-key'));
      fillKeySelect($('logs-key'));
    }
  }

  async function refreshKeys() {
    setKeys((await admin('/admin/keys')).keys);
    return keysCache;
  }

  function fillKeySelect(select) {
    const previous = select.value;
    const options = [el('option', { text: 'All keys' })];
    options[0].value = '';
    for (const k of keysCache) {
      const opt = el('option', { text: `${k.name} (${k.prefix}…)` });
      opt.value = k.id;
      options.push(opt);
    }
    select.replaceChildren(...options);
    select.value = keysCache.some((k) => k.id === previous) ? previous : '';
  }

  // ---------------------------------------------------------------- 2. Keys & budgets
  function budgetCell(k) {
    const cap = Number(k.token_cap);
    const used = Number(k.tokens_used);
    const ratio = cap > 0 ? used / cap : (used > 0 ? Infinity : 1);
    const pct = Number.isFinite(ratio) ? Math.round(ratio * 100) : 100;
    const level = ratio >= 0.9 ? 'crit' : ratio >= 0.7 ? 'warn' : '';

    const fill = el('div', { className: 'bar-fill' + (level ? ' ' + level : '') });
    fill.style.width = Math.min(Math.max(ratio, 0), 1) * 100 + '%';  // CSSOM: allowed by the CSP
    const bar = el('div', { className: 'bar' }, [fill]);
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', String(cap));
    bar.setAttribute('aria-valuenow', String(used));
    const text = el('span', {
      className: 'budget-text' + (level === 'crit' ? ' crit' : ''),
      text: `${fmtInt(used)} / ${fmtInt(cap)} (${pct}%)`,
    });
    return el('td', {}, [el('div', { className: 'budget' }, [bar, text])]);
  }

  function renderKeys() {
    const q = $('keys-search').value.trim().toLowerCase();
    const visible = sortRows('keys', q ? keysCache.filter((k) => k.name.toLowerCase().includes(q)) : keysCache);
    const rows = visible.map((k) => el('tr', {}, [
      td(k.name, 'name'),
      el('td', {}, [el('code', { text: k.prefix + '…' })]),
      budgetCell(k),
      td(fmtDate(k.created_at)),
    ]));
    $('keys-body').replaceChildren(...rows);
    $('keys-count').textContent = q
      ? `${visible.length} of ${keysCache.length} keys`
      : `${keysCache.length} ${keysCache.length === 1 ? 'key' : 'keys'}`;
    $('keys-empty').textContent = keysCache.length ? 'No key names match your search.' : 'No keys yet. Create one above.';
    $('keys-empty').hidden = rows.length > 0;
  }

  views.keys = {
    async refresh() { await refreshKeys(); renderKeys(); },
    load() { renderKeys(); runRefresh(false); },
  };

  async function onCreateKey(ev) {
    ev.preventDefault();
    const name = $('create-name').value.trim();
    const cap = Number($('create-cap').value);
    showError($('create-error'), '');
    if (!name) return showError($('create-error'), 'Name is required.');
    if (!Number.isInteger(cap) || cap < 0) return showError($('create-error'), 'Token cap must be a whole number ≥ 0.');
    const button = $('create-submit');
    button.disabled = true;
    try {
      const k = await admin('/admin/keys', { method: 'POST', body: { name, token_cap: cap } });
      createdKeys.set(k.key, k.id);
      lastCreated = { raw: k.key, id: k.id, name: k.name };
      $('new-key-name').textContent = k.name;
      $('new-key-value').textContent = k.key;
      $('new-key-copy').textContent = 'Copy';
      $('new-key').hidden = false;
      $('create-form').reset();
      $('create-cap').value = '5000';
      toast(`Key “${k.name}” created. Copy it now.`, 'success');
      await runRefresh(false);
    } catch (e) {
      if (e.status !== 401) {
        showError($('create-error'), `Could not create key: ${e.message}`);
        toast('Key was not created.', 'error');
      }
    } finally {
      button.disabled = false;
    }
  }

  async function onCopyKey() {
    const value = $('new-key-value').textContent;
    const btn = $('new-key-copy');
    try {
      await navigator.clipboard.writeText(value);
      btn.textContent = 'Copied ✓';
      toast('Key copied to the clipboard.', 'success');
    } catch (e) {
      // Clipboard API unavailable: select the text so Ctrl/Cmd+C works.
      const range = document.createRange();
      range.selectNodeContents($('new-key-value'));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      btn.textContent = 'Press Ctrl+C';
      toast('Clipboard unavailable: the key is selected, press Ctrl+C.', 'info');
    }
  }

  function onDismissKey() {
    $('new-key').hidden = true;
    $('new-key-value').textContent = '';  // the raw key stays only in createdKeys (this tab's memory)
  }

  // ---------------------------------------------------------------- 3. Usage & spend
  function statusCount(s, status) {
    const row = s.by_status.find((r) => r.name === status);
    return row ? row.requests : 0;
  }

  function renderUsage(s) {
    const t = s.totals;
    $('stat-cost').textContent = fmtINR(t.cost_inr);
    $('stat-cost').title = fmtINRExact(t.cost_inr);
    $('stat-requests').textContent = fmtInt(t.requests);
    $('stat-requests-sub').textContent =
      `${fmtInt(statusCount(s, 'ok'))} ok · ${fmtInt(statusCount(s, 'rejected_budget'))} over budget`;
    $('stat-tokens').textContent = fmtInt(t.tokens_in + t.tokens_out);
    $('stat-tokens-sub').textContent = `${fmtInt(t.tokens_in)} in · ${fmtInt(t.tokens_out)} out`;
    $('stat-mock').textContent = fmtInt(t.mock_fallbacks);
    $('daily-range').textContent = `${fmtDay(s.from)} – ${fmtDay(s.to)} (UTC days)`;

    Charts.dailyBars($('chart-daily'), s.daily, {
      value: (d) => d.cost_inr,
      format: fmtINR,
      tooltip: (d) => [
        fmtDay(d.day),
        `Spend: ${fmtINRExact(d.cost_inr)}`,
        `Requests: ${fmtInt(d.requests)}`,
        `Tokens: ${fmtInt(d.tokens)}`,
      ],
      xLabel: (d) => fmtDay(d.day, true),
      ariaLabel: 'Daily spend in INR',
      emptyMessage: 'No spend in this period.',
    });
    // Bar length by cost; if nothing cost anything (e.g. only mock or rejected), by request count.
    const breakdown = (container, rows, what) => {
      const byCost = rows.some((r) => r.cost_inr > 0);
      Charts.hbars(container, rows, {
        value: (r) => (byCost ? r.cost_inr : r.requests),
        label: (r) => r.name,
        valueText: (r) => `${fmtINR(r.cost_inr)} · ${fmtInt(r.requests)} req`,
        tooltip: (r) => [
          r.name,
          `Spend: ${fmtINRExact(r.cost_inr)}`,
          `Requests: ${fmtInt(r.requests)}`,
          `Tokens: ${fmtInt(r.tokens)}`,
        ],
        ariaLabel: `Spend by ${what}`,
        emptyMessage: 'No requests in this period.',
      });
    };
    breakdown($('chart-model'), s.by_model, 'model');
    breakdown($('chart-provider'), s.by_provider, 'provider');
  }

  async function fetchUsage() {
    const params = new URLSearchParams({ days: String(usageDays) });
    if ($('usage-key').value) params.set('key_id', $('usage-key').value);
    renderUsage(await admin('/admin/stats?' + params));
  }

  function paintDays() {
    for (const btn of document.querySelectorAll('.seg-btn')) {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.days) === usageDays));
    }
  }

  function onDaysClick(ev) {
    usageDays = Number(ev.currentTarget.dataset.days);
    paintDays();
    runRefresh(false);
  }

  views.usage = {
    async refresh() { await refreshKeys(); await fetchUsage(); },
    load() { runRefresh(false); },
  };

  // ---------------------------------------------------------------- 4. Request log
  function renderLogs() {
    const rows = sortRows('logs', logsCache);
    const trs = rows.map((r) => {
      const keyCell = td(r.key_name, 'name');
      keyCell.title = `${r.key_name} (${r.key_prefix}…)`;
      const costCell = td(fmtINR(r.cost_inr), 'num');
      costCell.title = fmtINRExact(r.cost_inr);
      return el('tr', {}, [
        td(fmtTime(r.created_at)),
        keyCell,
        td(r.model || '—'),
        el('td', {}, [badge(r.provider || '—', PROVIDER_BADGE[r.provider])]),
        el('td', {}, [badge(r.status, STATUS_BADGE[r.status])]),
        td(`${fmtInt(r.latency_ms)} ms`, 'num'),
        td(`${fmtInt(r.tokens_in)} / ${fmtInt(r.tokens_out)}`, 'num'),
        costCell,
      ]);
    });
    $('logs-body').replaceChildren(...trs);
    const status = $('logs-status').value;
    $('logs-count').textContent = `${fmtInt(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`
      + (status ? ` with status ${status}` : '') + (rows.length === 100 ? ' (latest 100)' : '');
    $('logs-empty').hidden = trs.length > 0;
  }

  async function fetchLogs() {
    const params = new URLSearchParams({ limit: '100' });
    if ($('logs-key').value) params.set('key_id', $('logs-key').value);
    if ($('logs-status').value) params.set('status', $('logs-status').value);
    logsCache = (await admin('/admin/logs?' + params)).logs;
    renderLogs();
  }

  views.logs = {
    async refresh() { await refreshKeys(); await fetchLogs(); },
    load() { runRefresh(false); },
  };

  // ---------------------------------------------------------------- 5. Playground
  // Which key row does a pasted raw key belong to? Keys created in this tab are known
  // by id; otherwise match the 8-char prefix and refuse to guess if it's ambiguous.
  function resolveKeyId(raw) {
    if (createdKeys.has(raw)) return createdKeys.get(raw);
    const matches = keysCache.filter((k) => k.prefix === raw.slice(0, 8));
    return matches.length === 1 ? matches[0].id : null;
  }

  function keyRowFor(raw) {
    const id = raw.startsWith('gw_') ? resolveKeyId(raw) : null;
    return (id && keysCache.find((x) => x.id === id)) || null;
  }

  function estimateReservation(prompt, maxTokens) {
    const codePoints = [...prompt].length;  // Python len() counts code points, not UTF-16 units
    return Math.ceil(codePoints / 4) + 4 + PROMPT_OVERHEAD_TOKENS + Math.min(maxTokens, MAX_TOKENS_CEILING);
  }

  function updateEstimate() {
    const out = $('play-estimate');
    const maxTokens = Number($('play-max').value);
    if (!Number.isInteger(maxTokens) || maxTokens < 1) { out.textContent = ''; return; }
    const need = estimateReservation($('play-prompt').value, maxTokens);
    const raw = $('play-key').value.trim();
    const k = raw ? keyRowFor(raw) : null;
    let text = `Estimated reservation: ${fmtInt(need)} tokens`;
    let over = false;
    if (!raw) {
      text += ' · paste a key to compare with its budget';
    } else if (!k) {
      text += ' · remaining budget: unknown (key not matched)';
    } else {
      const left = Math.max(k.token_cap - k.tokens_used, 0);
      over = need > left;
      text += ` · remaining: ${fmtInt(left)} of ${fmtInt(k.token_cap)}`
        + (over ? ' → would be rejected (429)' : ' → fits');
    }
    out.textContent = text;
    out.classList.toggle('over', over);
  }

  async function remainingText(raw) {
    try { await refreshKeys(); } catch (e) { return 'unknown'; }
    updateEstimate();
    const k = keyRowFor(raw);
    if (!k) return 'unknown (key not matched uniquely)';
    return `${fmtInt(Math.max(k.token_cap - k.tokens_used, 0))} of ${fmtInt(k.token_cap)} tokens`;
  }

  function resetPlayground() {
    $('play-idle').hidden = true;
    $('play-ok').hidden = true;
    $('play-err').hidden = true;
    $('play-err-budget').hidden = true;
  }

  function showPlayError(title, message, budget) {
    resetPlayground();
    $('play-err-title').textContent = title;
    $('play-err-msg').textContent = message;
    if (budget) {
      $('play-err-needed').textContent = `${fmtInt(budget.tokens_requested)} tokens`;
      $('play-err-left').textContent = `${fmtInt(Math.max(budget.token_cap - budget.tokens_used, 0))} tokens`;
      $('play-err-used').textContent = `${fmtInt(budget.tokens_used)} / ${fmtInt(budget.token_cap)}`;
      $('play-err-budget').hidden = false;
    }
    $('play-err').hidden = false;
  }

  async function onPlay(ev) {
    ev.preventDefault();
    const raw = $('play-key').value.trim();
    const prompt = $('play-prompt').value;
    const maxTokens = Number($('play-max').value);
    const model = $('play-model').value.trim();
    if (!raw.startsWith('gw_')) return showPlayError('Not a gateway key', 'Virtual keys start with gw_.');
    if (!prompt.trim()) return showPlayError('Empty prompt', 'Type a prompt to send.');
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 512) {
      return showPlayError('Invalid max_tokens', 'max_tokens must be a whole number from 1 to 512.');
    }
    const body = { messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens };
    if (model) body.model = model;

    const button = $('play-submit');
    button.disabled = true;
    button.textContent = 'Sending…';
    const started = performance.now();
    try {
      const { data, res } = await request('/v1/chat/completions', { method: 'POST', body, bearer: raw });
      const provider = res.headers.get('X-Provider') || 'unknown';
      const elapsed = Math.round(performance.now() - started);
      resetPlayground();
      const providerBadge = $('play-provider');
      providerBadge.textContent = `X-Provider: ${provider}`;
      providerBadge.className = 'badge ' + (PROVIDER_BADGE[provider] || '');
      $('play-model-used').textContent = data.model || '';
      $('play-latency').textContent = `${fmtInt(elapsed)} ms`;
      const choice = data.choices && data.choices[0];
      const content = choice && choice.message ? choice.message.content : '';
      $('play-reply').textContent = content ||
        '(empty reply: the model spent max_tokens on hidden reasoning; try a larger max_tokens)';
      const u = data.usage || {};
      $('play-tokens').textContent = data.mock
        ? '0 (mock replies are not billed)'
        : `${fmtInt(u.total_tokens)} (${fmtInt(u.prompt_tokens)} in · ${fmtInt(u.completion_tokens)} out)`;
      $('play-remaining').textContent = '…';
      $('play-ok').hidden = false;
      if (data.mock) toast('Provider unavailable: answered by the mock (not billed).', 'info');
      $('play-remaining').textContent = await remainingText(raw);
    } catch (e) {
      const err = (e.body && e.body.error) || {};
      if (e.status === 429 && err.type === 'budget_exceeded') {
        showPlayError('Budget exceeded (429)', err.message || 'This key is over its token budget.', err);
        toast('Blocked by the budget: 429 budget_exceeded.', 'error');
      } else if (e.status === 401) {
        showPlayError('Invalid key (401)', 'The gateway did not accept this virtual key.');
      } else if (e.status === 502) {
        showPlayError('Provider error (502)', e.message);
      } else if (e.status === 400) {
        showPlayError('Bad request (400)', e.message);
      } else {
        showPlayError('Request failed', e.message);
      }
      if (adminToken !== null) { try { await refreshKeys(); } catch (e2) { /* keep the old estimate */ } }
      updateEstimate();
    } finally {
      button.disabled = false;
      button.textContent = 'Send request';
    }
  }

  function useLastCreatedKey() {
    if (!lastCreated) return;
    $('play-key').value = lastCreated.raw;
    $('play-key-hint').textContent = `Using the key you just created: ${lastCreated.name}`;
    switchTab('playground');
  }

  function toggleKeyVisibility() {
    const input = $('play-key');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('play-key-toggle').textContent = show ? 'Hide' : 'Show';
  }

  views.playground = {
    async load() {
      $('play-prompt').focus();
      updateEstimate();
      try { await refreshKeys(); } catch (e) { return; }
      updateEstimate();
    },
  };

  // ---------------------------------------------------------------- wiring
  document.addEventListener('DOMContentLoaded', () => {
    $('login-form').addEventListener('submit', onLogin);
    $('signout').addEventListener('click', () => signOut());
    for (const btn of document.querySelectorAll('.tab')) {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    }
    for (const btn of document.querySelectorAll('button.sort')) btn.addEventListener('click', onSortClick);
    for (const btn of document.querySelectorAll('.seg-btn')) btn.addEventListener('click', onDaysClick);
    $('refresh-toggle').addEventListener('click', onToggleRefresh);
    document.addEventListener('visibilitychange', onVisibilityChange);
    $('keys-search').addEventListener('input', renderKeys);
    $('create-form').addEventListener('submit', onCreateKey);
    $('new-key-copy').addEventListener('click', onCopyKey);
    $('new-key-dismiss').addEventListener('click', onDismissKey);
    $('usage-key').addEventListener('change', () => runRefresh(false));
    $('logs-key').addEventListener('change', () => runRefresh(false));
    $('logs-status').addEventListener('change', () => runRefresh(false));
    $('play-form').addEventListener('submit', onPlay);
    $('play-key-toggle').addEventListener('click', toggleKeyVisibility);
    $('play-key').addEventListener('input', updateEstimate);
    $('play-prompt').addEventListener('input', updateEstimate);
    $('play-max').addEventListener('input', updateEstimate);
    $('new-key-play').addEventListener('click', useLastCreatedKey);
    paintSortHeaders('keys');
    paintSortHeaders('logs');
    paintDays();
    $('login-token').focus();
  });
})();
