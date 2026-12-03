/* Tiny inline-SVG charts. Built with createElementNS + textContent only. */
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';  // SVG namespace identifier, not a network request

  function node(tag, attrs = {}, text) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    if (text !== undefined) n.textContent = String(text);
    return n;
  }

  function emptyState(container, message) {
    hideTip();
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = message;
    container.replaceChildren(p);
  }

  function truncate(s, n) {
    s = String(s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  // ---------------------------------------------------------------- shared hover tooltip
  // One absolutely-positioned <div> for every chart; lines go in via textContent and the
  // position via CSSOM (el.style), which the page's CSP allows (no style attributes).
  let tip = null;
  function tipEl() {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'chart-tip';
      tip.hidden = true;
      tip.setAttribute('role', 'tooltip');
      document.body.append(tip);
    }
    return tip;
  }
  function hideTip() { if (tip) tip.hidden = true; }

  function showTip(ev, lines) {
    const t = tipEl();
    t.replaceChildren(...lines.map((line, i) => {
      const row = document.createElement('div');
      if (i === 0) row.className = 'chart-tip-title';
      row.textContent = String(line);
      return row;
    }));
    t.hidden = false;
    const pad = 14;
    const w = t.offsetWidth || 180, h = t.offsetHeight || 60;
    const vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    let x = ev.clientX + pad, y = ev.clientY + pad;
    if (x + w > vw - 8) x = ev.clientX - w - pad;
    if (y + h > vh - 8) y = ev.clientY - h - pad;
    t.style.left = Math.max(8, Math.min(x, vw - w - 8)) + 'px';
    t.style.top = Math.max(8, Math.min(y, vh - h - 8)) + 'px';
  }

  // Hover target: shows `lines` while the pointer is over it; also labels it for screen readers.
  function hover(target, lines) {
    target.setAttribute('aria-label', lines.join(', '));
    target.addEventListener('mouseenter', (ev) => showTip(ev, lines));
    target.addEventListener('mousemove', (ev) => showTip(ev, lines));
    target.addEventListener('mouseleave', hideTip);
  }

  /* Vertical bars, one per point (e.g. a day). Each column is a hover target.
   * opts: value(p) -> number, format(n) -> axis text, tooltip(p) -> [lines],
   *       xLabel(p) -> string, ariaLabel, emptyMessage */
  function dailyBars(container, points, opts) {
    const values = points.map(opts.value);
    const max = Math.max(0, ...values);
    if (!points.length || max === 0) return emptyState(container, opts.emptyMessage || 'No data in this period.');

    const W = 720, H = 220, padL = 64, padR = 8, padT = 12, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const svg = node('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': opts.ariaLabel || 'bar chart' });

    for (const f of [0, 0.5, 1]) {
      const y = padT + plotH * (1 - f);
      svg.append(node('line', { x1: padL, x2: W - padR, y1: y, y2: y, class: 'svg-grid' }));
      svg.append(node('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', class: 'svg-axis' }, opts.format(max * f)));
    }

    const step = plotW / points.length;
    const barW = Math.max(2, Math.min(28, step * 0.7));
    points.forEach((p, i) => {
      const g = node('g', { class: 'svg-col' });
      // Full-height transparent column so even zero days can be hovered.
      g.append(node('rect', { x: padL + i * step, y: padT, width: step, height: plotH, class: 'svg-hit' }));
      const h = values[i] > 0 ? Math.max(2, (plotH * values[i]) / max) : 0;
      g.append(node('rect', {
        x: padL + i * step + (step - barW) / 2, y: padT + plotH - h,
        width: barW, height: h, rx: Math.min(3, barW / 2), class: 'svg-bar',
      }));
      hover(g, opts.tooltip(p));
      svg.append(g);
    });

    const labelAt = new Set([0, Math.floor((points.length - 1) / 2), points.length - 1]);
    for (const i of labelAt) {
      const anchor = i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
      const x = i === 0 ? padL : i === points.length - 1 ? W - padR : padL + i * step + step / 2;
      svg.append(node('text', { x, y: H - 8, 'text-anchor': anchor, class: 'svg-axis' }, opts.xLabel(points[i])));
    }
    hideTip();
    container.replaceChildren(svg);
  }

  /* Horizontal bars, one row per item (e.g. per model). Each row is a hover target.
   * opts: value(item) -> number, label(item) -> string, valueText(item) -> string,
   *       tooltip(item) -> [lines], emptyMessage */
  function hbars(container, items, opts) {
    if (!items.length) return emptyState(container, opts.emptyMessage || 'No data in this period.');
    const values = items.map(opts.value);
    const max = Math.max(0, ...values) || 1;
    const W = 520, rowH = 34, labelW = 150, valueW = 150;
    const barX = labelW + 8, barMaxW = W - labelW - valueW - 16;
    const H = items.length * rowH;
    const svg = node('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': opts.ariaLabel || 'breakdown' });

    items.forEach((item, i) => {
      const y = i * rowH;
      const g = node('g', { class: 'svg-col' });
      g.append(node('rect', { x: 0, y, width: W, height: rowH, class: 'svg-hit' }));
      g.append(node('text', { x: 0, y: y + rowH / 2 + 4, class: 'svg-label' }, truncate(opts.label(item), 22)));
      g.append(node('rect', { x: barX, y: y + rowH / 2 - 5, width: barMaxW, height: 10, rx: 5, class: 'svg-track' }));
      const w = values[i] > 0 ? Math.max(4, (barMaxW * values[i]) / max) : 0;
      g.append(node('rect', { x: barX, y: y + rowH / 2 - 5, width: w, height: 10, rx: 5, class: 'svg-bar' }));
      g.append(node('text', { x: W, y: y + rowH / 2 + 4, 'text-anchor': 'end', class: 'svg-value' }, opts.valueText(item)));
      hover(g, opts.tooltip(item));
      svg.append(g);
    });
    hideTip();
    container.replaceChildren(svg);
  }

  window.Charts = Object.freeze({ dailyBars, hbars, hideTip });
})();
