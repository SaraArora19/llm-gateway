// Runs app/static/charts.js against a minimal DOM stub and checks the SVG it builds.
// Usage: node scripts/ui_charts_test.js app/static/charts.js
const fs = require('fs');
const path = process.argv[2];

class Node_ {
  constructor(tag) {
    this.tag = tag; this.attrs = {}; this.children = []; this._text = ''; this.className = '';
    this.hidden = false; this.style = {}; this.listeners = {};
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...c) { this.children.push(...c); }
  replaceChildren(...c) { this.children = c; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  fire(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); }
  set textContent(v) { this._text = v; } get textContent() { return this._text; }
  all(tag) { const out = []; const walk = (n) => { if (n.tag === tag) out.push(n); n.children.forEach(walk); }; walk(this); return out; }
  byClass(cls) { const out = []; const walk = (n) => { if (n.attrs && n.attrs.class === cls) out.push(n); n.children.forEach(walk); }; walk(this); return out; }
}
const body = new Node_('body');
global.document = { createElementNS: (ns, t) => new Node_(t), createElement: (t) => new Node_(t), body };
global.window = {};
eval(fs.readFileSync(path, 'utf8'));
const Charts = window.Charts;

let fails = 0;
const ok = (cond, label) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) fails++; };
const noBadNumbers = (svg) => {
  for (const n of [...svg.all('rect'), ...svg.all('text'), ...svg.all('line')]) {
    for (const [k, v] of Object.entries(n.attrs)) {
      if (/^(x|y|x1|x2|y1|y2|width|height|rx)$/.test(k) && !(Number.isFinite(Number(v)) && Number(v) >= 0)) return `${n.tag}.${k}=${v}`;
    }
  }
  return null;
};
const tip = () => body.children.find((n) => n.className === 'chart-tip');
const tipLines = () => tip().children.map((c) => c.textContent);

// daily: 30 days, two with spend
const days = Array.from({ length: 30 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, '0')}`, cost_inr: 0, requests: 0, tokens: 0 }));
days[10].cost_inr = 0.012345; days[10].requests = 3; days[10].tokens = 300;
days[29].cost_inr = 0.004; days[29].requests = 1;
const c1 = new Node_('div');
Charts.dailyBars(c1, days, {
  value: (d) => d.cost_inr, format: (n) => n.toFixed(4), xLabel: (d) => d.day.slice(5),
  tooltip: (d) => [d.day, `Spend: ₹${d.cost_inr.toFixed(6)}`, `Requests: ${d.requests}`, `Tokens: ${d.tokens}`],
});
const svg1 = c1.children[0];
ok(svg1 && svg1.tag === 'svg', 'dailyBars renders an <svg>');
ok(svg1.byClass('svg-bar').length === 30 && svg1.byClass('svg-hit').length === 30, 'one bar + one hover target per day');
ok(svg1.byClass('svg-bar').filter((r) => Number(r.attrs.height) > 0).length === 2, 'only days with spend have height');
ok(svg1.byClass('svg-hit').every((r) => Number(r.attrs.height) > 0), 'hover targets are full height (zero days hoverable)');
ok(noBadNumbers(svg1) === null, 'no NaN/negative coordinates: ' + noBadNumbers(svg1));
ok(svg1.all('text').filter((t) => /^\d\d-\d\d$/.test(t.textContent)).length === 3, '3 x-axis date labels');
ok(svg1.all('title').length === 0, 'no native <title> tooltips (custom tooltip instead)');

// hover shows exact values, leave hides
const col = svg1.byClass('svg-col')[10];
col.fire('mouseenter', { clientX: 100, clientY: 100 });
ok(tip() && tip().hidden === false, 'mouseenter shows the tooltip');
ok(JSON.stringify(tipLines()) === JSON.stringify(['2026-11-11', 'Spend: ₹0.012345', 'Requests: 3', 'Tokens: 300']),
  'tooltip has exact values: ' + JSON.stringify(tipLines()));
ok(tip().style.left === '114px' && tip().style.top === '114px', 'tooltip positioned next to the pointer via CSSOM');
col.fire('mouseleave');
ok(tip().hidden === true, 'mouseleave hides the tooltip');
ok(col.attrs['aria-label'].includes('Spend: ₹0.012345'), 'hover target has an aria-label with the values');

const c2 = new Node_('div');
Charts.dailyBars(c2, days.map((d) => ({ ...d, cost_inr: 0 })), { value: (d) => d.cost_inr, format: String, tooltip: () => [], xLabel: String, emptyMessage: 'No spend' });
ok(c2.children[0].tag === 'p' && c2.children[0].textContent === 'No spend', 'all-zero series -> empty state text');

const one = new Node_('div');
Charts.dailyBars(one, [{ day: '2026-12-03', cost_inr: 1 }], { value: (d) => d.cost_inr, format: String, tooltip: () => ['x'], xLabel: (d) => d.day });
ok(noBadNumbers(one.children[0]) === null, 'single-day series has valid coordinates');

// hbars with a hostile, long label
const hostile = '<img src=x onerror=alert(1)> a very long model name indeed';
const c3 = new Node_('div');
Charts.hbars(c3, [{ name: 'openai/gpt-oss-20b', cost_inr: 0.02, requests: 4 }, { name: hostile, cost_inr: 0, requests: 1 }], {
  value: (r) => r.cost_inr, label: (r) => r.name, valueText: (r) => `₹${r.cost_inr}`,
  tooltip: (r) => [r.name, `Requests: ${r.requests}`],
});
const svg3 = c3.children[0];
ok(svg3.byClass('svg-track').length === 2 && svg3.byClass('svg-bar').length === 2 && svg3.byClass('svg-hit').length === 2,
  'hbars: hover target + track + bar per row');
ok(noBadNumbers(svg3) === null, 'hbars: valid coordinates: ' + noBadNumbers(svg3));
const lbl = svg3.all('text').find((t) => t.textContent.startsWith('<img'));
ok(lbl && lbl.textContent.length === 22 && lbl.textContent.endsWith('…'), 'long label truncated to 22 chars');
// Pointer near the bottom-right corner of the stub's 1024x768 viewport (tooltip ~180x60).
svg3.byClass('svg-col')[1].fire('mouseenter', { clientX: 1000, clientY: 740 });
ok(tipLines()[0] === hostile, 'full hostile label shown as plain text in the tooltip');
ok(tip().style.left === '806px' && tip().style.top === '666px',
  `tooltip flips left/up near the edge (got ${tip().style.left}, ${tip().style.top})`);

const c4 = new Node_('div');
Charts.hbars(c4, [], { value: () => 0, label: () => '', valueText: () => '', tooltip: () => [], emptyMessage: 'Nothing' });
ok(c4.children[0].textContent === 'Nothing', 'hbars empty list -> empty state');
ok(tip().hidden === true, 're-render hides a stale tooltip');

console.log(fails ? `${fails} FAILED` : 'all chart checks passed');
process.exit(fails ? 1 : 0);
