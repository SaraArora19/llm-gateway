// Runs app/static/charts.js against a minimal DOM stub and checks the SVG it builds.
const fs = require('fs');
const path = process.argv[2];

class Node_ {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this._text = ''; this.className = ''; }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...c) { this.children.push(...c); }
  replaceChildren(...c) { this.children = c; }
  set textContent(v) { this._text = v; } get textContent() { return this._text; }
  all(tag) { const out = []; const walk = (n) => { if (n.tag === tag) out.push(n); n.children.forEach(walk); }; walk(this); return out; }
}
global.document = { createElementNS: (ns, t) => new Node_(t), createElement: (t) => new Node_(t) };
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

// daily: 30 days, two with spend
const days = Array.from({ length: 30 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, '0')}`, cost_inr: 0, requests: 0, tokens: 0 }));
days[10].cost_inr = 0.0123; days[10].requests = 3; days[29].cost_inr = 0.004; days[29].requests = 1;
const c1 = new Node_('div');
Charts.dailyBars(c1, days, { value: d => d.cost_inr, format: n => n.toFixed(4), tooltip: d => d.day, xLabel: d => d.day.slice(5) });
const svg1 = c1.children[0];
ok(svg1 && svg1.tag === 'svg', 'dailyBars renders an <svg>');
ok(svg1.all('rect').length === 30, 'one bar per day (30)');
ok(svg1.all('rect').filter(r => Number(r.attrs.height) > 0).length === 2, 'only days with spend have height');
ok(noBadNumbers(svg1) === null, 'no NaN/negative coordinates: ' + noBadNumbers(svg1));
ok(svg1.all('text').filter(t => /^\d\d-\d\d$/.test(t.textContent)).length === 3, '3 x-axis date labels');

const c2 = new Node_('div');
Charts.dailyBars(c2, days.map(d => ({ ...d, cost_inr: 0 })), { value: d => d.cost_inr, format: String, tooltip: String, xLabel: String, emptyMessage: 'No spend' });
ok(c2.children[0].tag === 'p' && c2.children[0].textContent === 'No spend', 'all-zero series -> empty state text');

const one = new Node_('div');
Charts.dailyBars(one, [{ day: '2026-12-03', cost_inr: 1 }], { value: d => d.cost_inr, format: String, tooltip: String, xLabel: d => d.day });
ok(noBadNumbers(one.children[0]) === null, 'single-day series has valid coordinates');

// hbars with a hostile, long label
const hostile = '<img src=x onerror=alert(1)> a very long model name indeed';
const c3 = new Node_('div');
Charts.hbars(c3, [{ name: 'openai/gpt-oss-20b', cost_inr: 0.02 }, { name: hostile, cost_inr: 0 }],
  { value: r => r.cost_inr, label: r => r.name, valueText: r => `₹${r.cost_inr}` });
const svg3 = c3.children[0];
ok(svg3.all('rect').length === 4, 'hbars: track + bar per row');
ok(noBadNumbers(svg3) === null, 'hbars: valid coordinates: ' + noBadNumbers(svg3));
const lbl = svg3.all('text').find(t => t.textContent.startsWith('<img'));
ok(lbl && lbl.textContent.length === 22 && lbl.textContent.endsWith('…'), 'long label truncated to 22 chars');
ok(svg3.all('title').some(t => t.textContent === hostile), 'full hostile label kept as plain text in <title>');

const c4 = new Node_('div');
Charts.hbars(c4, [], { value: r => 0, label: r => '', valueText: r => '', emptyMessage: 'Nothing' });
ok(c4.children[0].textContent === 'Nothing', 'hbars empty list -> empty state');

console.log(fails ? `${fails} FAILED` : 'all chart checks passed');
process.exit(fails ? 1 : 0);
