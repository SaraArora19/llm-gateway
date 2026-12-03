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
    $('login-token').focus();
  });
})();
