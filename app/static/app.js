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
  let currentTab = 'keys';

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

  // ---------------------------------------------------------------- formatting
  const intFmt = new Intl.NumberFormat('en-IN');
  const fmtInt = (n) => intFmt.format(Number(n) || 0);
  function fmtINR(n) {
    const v = Number(n) || 0;
    const digits = v === 0 ? 2 : v < 0.01 ? 6 : v < 1 ? 4 : 2;
    return '₹' + v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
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
      keysCache = data.keys;
      $('view-login').hidden = true;
      $('topbar').hidden = false;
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
    $('keys-body').replaceChildren();
    $('logs-body').replaceChildren();
    $('new-key').hidden = true;
    $('new-key-value').textContent = '';
    $('play-key').value = '';
    $('play-key').type = 'password';
    $('play-key-toggle').textContent = 'Show';
    $('play-key-hint').textContent = 'Paste a gw_ key, or create one under Keys and choose “Use in playground”.';
    $('play-reply').textContent = '';
    $('play-ok').hidden = true;
    $('play-err').hidden = true;
    $('play-idle').hidden = false;
    $('topbar').hidden = true;
    for (const v of document.querySelectorAll('.view')) v.hidden = true;
    $('view-login').hidden = false;
    showError($('login-error'), message);
    $('login-token').focus();
  }

  const views = {};  // tab name -> { load() }

  function switchTab(name) {
    currentTab = name;
    for (const btn of document.querySelectorAll('.tab')) {
      if (btn.dataset.tab === name) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== 'view-' + name;
    if (views[name] && views[name].load) views[name].load();
  }

  // ---------------------------------------------------------------- shared: key list + selects
  async function refreshKeys() {
    keysCache = (await admin('/admin/keys')).keys;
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
    const rows = keysCache.map((k) => el('tr', {}, [
      td(k.name, 'name'),
      el('td', {}, [el('code', { text: k.prefix + '…' })]),
      budgetCell(k),
      td(fmtDate(k.created_at)),
    ]));
    $('keys-body').replaceChildren(...rows);
    $('keys-empty').hidden = rows.length > 0;
  }

  views.keys = {
    async load() {
      try { await refreshKeys(); renderKeys(); } catch (e) { /* 401 handled in admin() */ }
    },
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
      await refreshKeys();
      renderKeys();
    } catch (e) {
      if (e.status !== 401) showError($('create-error'), `Could not create key: ${e.message}`);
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
    } catch (e) {
      // Clipboard API unavailable: select the text so Ctrl/Cmd+C works.
      const range = document.createRange();
      range.selectNodeContents($('new-key-value'));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      btn.textContent = 'Press Ctrl+C';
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
      tooltip: (d) => `${fmtDay(d.day)}: ${fmtINR(d.cost_inr)} · ${fmtInt(d.requests)} requests · ${fmtInt(d.tokens)} tokens`,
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
        ariaLabel: `Spend by ${what}`,
        emptyMessage: 'No requests in this period.',
      });
    };
    breakdown($('chart-model'), s.by_model, 'model');
    breakdown($('chart-provider'), s.by_provider, 'provider');
  }

  async function loadUsage() {
    const params = new URLSearchParams({ days: $('usage-days').value });
    if ($('usage-key').value) params.set('key_id', $('usage-key').value);
    showError($('usage-error'), '');
    try {
      renderUsage(await admin('/admin/stats?' + params));
    } catch (e) {
      if (e.status !== 401) showError($('usage-error'), `Could not load usage: ${e.message}`);
    }
  }

  views.usage = {
    async load() {
      try { await refreshKeys(); } catch (e) { return; }
      fillKeySelect($('usage-key'));
      await loadUsage();
    },
  };

  // ---------------------------------------------------------------- 4. Request log
  function renderLogs(rows) {
    const trs = rows.map((r) => {
      const keyCell = td(r.key_name, 'name');
      keyCell.title = `${r.key_name} (${r.key_prefix}…)`;
      return el('tr', {}, [
        td(fmtTime(r.created_at)),
        keyCell,
        td(r.model || '—'),
        el('td', {}, [badge(r.provider || '—', PROVIDER_BADGE[r.provider])]),
        el('td', {}, [badge(r.status, STATUS_BADGE[r.status])]),
        td(`${fmtInt(r.latency_ms)} ms`, 'num'),
        td(`${fmtInt(r.tokens_in)} / ${fmtInt(r.tokens_out)}`, 'num'),
        td(fmtINR(r.cost_inr), 'num'),
      ]);
    });
    $('logs-body').replaceChildren(...trs);
    $('logs-empty').hidden = trs.length > 0;
  }

  async function loadLogs() {
    const params = new URLSearchParams({ limit: '100' });
    if ($('logs-key').value) params.set('key_id', $('logs-key').value);
    if ($('logs-status').value) params.set('status', $('logs-status').value);
    showError($('logs-error'), '');
    try {
      renderLogs((await admin('/admin/logs?' + params)).logs);
    } catch (e) {
      if (e.status !== 401) showError($('logs-error'), `Could not load the request log: ${e.message}`);
    }
  }

  views.logs = {
    async load() {
      try { await refreshKeys(); } catch (e) { return; }
      fillKeySelect($('logs-key'));
      await loadLogs();
    },
  };

  // ---------------------------------------------------------------- 5. Playground
  // Which key row does a pasted raw key belong to? Keys created in this tab are known
  // by id; otherwise match the 8-char prefix and refuse to guess if it's ambiguous.
  function resolveKeyId(raw) {
    if (createdKeys.has(raw)) return createdKeys.get(raw);
    const matches = keysCache.filter((k) => k.prefix === raw.slice(0, 8));
    return matches.length === 1 ? matches[0].id : null;
  }

  async function remainingText(raw) {
    try { await refreshKeys(); } catch (e) { return 'unknown'; }
    const id = resolveKeyId(raw);
    const k = id && keysCache.find((x) => x.id === id);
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
      $('play-remaining').textContent = await remainingText(raw);
    } catch (e) {
      const err = (e.body && e.body.error) || {};
      if (e.status === 429 && err.type === 'budget_exceeded') {
        showPlayError('Budget exceeded (429)', err.message || 'This key is over its token budget.', err);
      } else if (e.status === 401) {
        showPlayError('Invalid key (401)', 'The gateway did not accept this virtual key.');
      } else if (e.status === 502) {
        showPlayError('Provider error (502)', e.message);
      } else if (e.status === 400) {
        showPlayError('Bad request (400)', e.message);
      } else {
        showPlayError('Request failed', e.message);
      }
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

  views.playground = { load() { $('play-prompt').focus(); } };

  // ---------------------------------------------------------------- wiring
  document.addEventListener('DOMContentLoaded', () => {
    $('login-form').addEventListener('submit', onLogin);
    $('signout').addEventListener('click', () => signOut());
    for (const btn of document.querySelectorAll('.tab')) {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    }
    $('keys-refresh').addEventListener('click', () => views.keys.load());
    $('create-form').addEventListener('submit', onCreateKey);
    $('new-key-copy').addEventListener('click', onCopyKey);
    $('new-key-dismiss').addEventListener('click', onDismissKey);
    $('usage-key').addEventListener('change', loadUsage);
    $('usage-days').addEventListener('change', loadUsage);
    $('logs-key').addEventListener('change', loadLogs);
    $('logs-status').addEventListener('change', loadLogs);
    $('logs-refresh').addEventListener('click', loadLogs);
    $('play-form').addEventListener('submit', onPlay);
    $('play-key-toggle').addEventListener('click', toggleKeyVisibility);
    $('new-key-play').addEventListener('click', useLastCreatedKey);
    $('login-token').focus();
  });
})();
