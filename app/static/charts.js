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
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = message;
    container.replaceChildren(p);
  }

  function truncate(s, n) {
    s = String(s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  /* Vertical bars, one per point (e.g. a day).
   * opts: value(p) -> number, format(n) -> axis text, tooltip(p) -> string,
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
      const h = values[i] > 0 ? Math.max(2, (plotH * values[i]) / max) : 0;
      const rect = node('rect', {
        x: padL + i * step + (step - barW) / 2, y: padT + plotH - h,
        width: barW, height: h, rx: Math.min(3, barW / 2), class: 'svg-bar',
      });
      rect.append(node('title', {}, opts.tooltip(p)));
      svg.append(rect);
    });

    const labelAt = new Set([0, Math.floor((points.length - 1) / 2), points.length - 1]);
    for (const i of labelAt) {
      const anchor = i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
      const x = i === 0 ? padL : i === points.length - 1 ? W - padR : padL + i * step + step / 2;
      svg.append(node('text', { x, y: H - 8, 'text-anchor': anchor, class: 'svg-axis' }, opts.xLabel(points[i])));
    }
    container.replaceChildren(svg);
  }

  /* Horizontal bars, one row per item (e.g. per model).
   * opts: value(item) -> number, label(item) -> string, valueText(item) -> string, emptyMessage */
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
      const full = opts.label(item);
      const label = node('text', { x: 0, y: y + rowH / 2 + 4, class: 'svg-label' }, truncate(full, 22));
      label.append(node('title', {}, full));
      svg.append(label);
      svg.append(node('rect', { x: barX, y: y + rowH / 2 - 5, width: barMaxW, height: 10, rx: 5, class: 'svg-track' }));
      const w = values[i] > 0 ? Math.max(4, (barMaxW * values[i]) / max) : 0;
      const bar = node('rect', { x: barX, y: y + rowH / 2 - 5, width: w, height: 10, rx: 5, class: 'svg-bar' });
      bar.append(node('title', {}, `${full}: ${opts.valueText(item)}`));
      svg.append(bar);
      svg.append(node('text', { x: W, y: y + rowH / 2 + 4, 'text-anchor': 'end', class: 'svg-value' }, opts.valueText(item)));
    });
    container.replaceChildren(svg);
  }

  window.Charts = Object.freeze({ dailyBars, hbars });
})();
