// Small dependency-free SVG charts for agent progress pages: line/area/bar series, a
// burn-down and sparklines. Colors come from the foundation tokens (--ds-series-1 … 8, --ds-line,
// --ds-muted, --ds-surface), selected for light and dark, never inverted; the chart CSS installs
// itself on first render. Every chart has a text summary
// (aria-label + <figcaption>), a legend for two or more series, a keyboard- and
// pointer-reachable value readout, and an optional table view.
import { useStyle } from './foundation.mjs';

/** @typedef {readonly [x: number, y: number]} ChartPoint */
/** @typedef {{ readonly name: string, readonly points: readonly ChartPoint[] }} ChartSeries */

const SVG = 'http://www.w3.org/2000/svg';
/**
 * @template {keyof SVGElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, unknown>} [attrs]
 * @returns {SVGElementTagNameMap[K]}
 */
const svg = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  return node;
};
/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} [text]
 * @param {string} [className]
 * @returns {HTMLElementTagNameMap[K]}
 */
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};

export const SERIES_COLORS = Object.freeze(['var(--ds-series-1)', 'var(--ds-series-2)', 'var(--ds-series-3)', 'var(--ds-series-4)', 'var(--ds-series-5)', 'var(--ds-series-6)', 'var(--ds-series-7)', 'var(--ds-series-8)']);

const compact = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2, notation: 'compact' });
const plain = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
/** Plain digits below 100,000 (2,450 MB), compact above (1.2M). */
export const formatValue = (/** @type {number} */ value, unit = '') => `${(Math.abs(value) >= 100_000 ? compact : plain).format(value)}${unit ? (unit === '%' ? '%' : ` ${unit}`) : ''}`;
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
/** Treat x as epoch milliseconds when it looks like one (after 2001). */
export const isTime = (/** @type {readonly number[]} */ values) => values.length > 0 && values.every(x => x > 1e12);
const formatX = (/** @type {number} */ x, /** @type {boolean} */ time, /** @type {number} */ span) => time ? (span > 36 * 3_600_000 ? dayFormat : timeFormat).format(new Date(x)) : compact.format(x);

/**
 * @param {number} min
 * @param {number} max
 */
function ticks(min, max, count = 4) {
  if (!(max > min)) return [min];
  const step = 10 ** Math.floor(Math.log10((max - min) / count));
  const nice = [1, 2, 2.5, 5, 10].map(f => f * step).find(s => (max - min) / s <= count) ?? step * 10;
  /** @type {number[]} */ const out = [];
  for (let v = Math.ceil(min / nice) * nice; v <= max + nice * 1e-9; v += nice) out.push(Math.round(v / nice) * nice);
  return out;
}

/**
 * Render `series` ([{ name, points: [[x, y], ...] }]) as one chart. `kind` is line, area,
 * step (a burn-down) or bar. Returns a <figure> element.
 * @param {{ title?: string, series: readonly ChartSeries[], kind?: string, unit?: string, width?: number, height?: number, yMin?: number, summary?: string, colors?: readonly string[], table?: boolean, dashed?: readonly string[] }} options
 * @returns {HTMLElement}
 */
export function renderChart({ title, series, kind = 'line', unit = '', width: requestedWidth = 640, height = 180, yMin, summary, colors = SERIES_COLORS, table = true, dashed = [] }) {
  ensureStyle();
  const figure = el('figure', undefined, 'viz');
  const width = Math.max(240, Math.round(requestedWidth)), pad = { top: 12, right: 12, bottom: 26, left: 44 };
  const all = series.flatMap(item => item.points);
  if (!all.length) {
    figure.append(el('p', 'No data yet.', 'viz-empty'));
    return figure;
  }
  const xs = all.map(point => point[0]), ys = all.map(point => point[1]);
  const time = isTime(xs);
  let xMin = Math.min(...xs), xMax = Math.max(...xs);
  if (xMin === xMax) { xMin -= time ? 60_000 : 1; xMax += time ? 60_000 : 1; }
  let lo = yMin ?? Math.min(0, ...ys), hi = Math.max(...ys);
  if (lo === hi) hi = lo + 1;
  const yTicks = ticks(lo, hi);
  hi = Math.max(hi, /** @type {number} */ (yTicks.at(-1))); // `ticks` gives at least one lo = Math.min(lo, yTicks[0]);
  const plotW = width - pad.left - pad.right, plotH = height - pad.top - pad.bottom;
  const sx = (/** @type {number} */ x) => pad.left + ((x - xMin) / (xMax - xMin)) * plotW;
  const sy = (/** @type {number} */ y) => pad.top + plotH - ((y - lo) / (hi - lo)) * plotH;
  const label = summary ?? `${title ?? 'Chart'}: ${series.map(item => `${item.name} latest ${formatValue(item.points.at(-1)?.[1] ?? 0, unit)}`).join(', ')}`;
  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label , width, height, class: 'viz-svg' });
  const grid = svg('g', { class: 'viz-grid' });
  for (const value of yTicks) {
    grid.append(svg('line', { x1: pad.left, x2: width - pad.right, y1: sy(value), y2: sy(value) }));
    const text = svg('text', { x: pad.left - 6, y: sy(value) + 4, 'text-anchor': 'end' }); text.textContent = formatValue(value, unit === '%' ? '%' : ''); grid.append(text);
  }
  for (const x of [xMin, (xMin + xMax) / 2, xMax]) {
    const text = svg('text', { x: sx(x), y: height - 8, 'text-anchor': x === xMin ? 'start' : x === xMax ? 'end' : 'middle' });
    text.textContent = formatX(x, time, xMax - xMin); grid.append(text);
  }
  root.append(grid);
  series.forEach((item, index) => {
    const color = colors[index % colors.length];
    const points = [...item.points].sort((a, b) => a[0] - b[0]);
    if (kind === 'bar') {
      const slots = Math.max(1, ...series.map(s => s.points.length));
      const slot = plotW / slots, barW = Math.max(2, (slot - 2) / series.length - 2);
      points.forEach((point, i) => {
        const x = pad.left + i * slot + 1 + index * (barW + 2), y = sy(Math.max(0, point[1])), base = sy(Math.max(lo, 0));
        root.append(svg('rect', { x, y: Math.min(y, base), width: barW, height: Math.max(1, Math.abs(base - y)), rx: Math.min(4, barW / 2), fill: color, class: 'viz-bar' }));
      });
      return;
    }
    let d = '';
    points.forEach((point, i) => {
      const x = sx(point[0]), y = sy(point[1]);
      if (i === 0) d += `M${x},${y}`;
      else if (kind === 'step') d += `H${x}V${y}`;
      else d += `L${x},${y}`;
    });
    if (kind === 'area' && points.length > 1) root.append(svg('path', { d: `${d}L${sx(/** @type {ChartPoint} */ (points.at(-1))[0])},${sy(Math.max(lo, 0))}L${sx(points[0][0])},${sy(Math.max(lo, 0))}Z`, fill: color, 'fill-opacity': 0.15, stroke: 'none' }));
    root.append(svg('path', { d, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke', ...(dashed.includes(item.name) ? { 'stroke-dasharray': '6 4' } : {}) }));
    const last = points.at(-1);
    if (!last) return; // a series with no points yet
    root.append(svg('circle', { cx: sx(last[0]), cy: sy(last[1]), r: 4, fill: color, stroke: 'var(--ds-surface)', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }));
  });
  // Hover / focus readout: the nearest x across all series.
  const cross = svg('line', { class: 'viz-cross', y1: pad.top, y2: pad.top + plotH, visibility: 'hidden' });
  root.append(cross);
  const readout = el('div', '', 'viz-readout'); readout.setAttribute('aria-live', 'polite'); readout.hidden = true;
  const xsSorted = [...new Set(xs)].sort((a, b) => a - b);
  const show = (/** @type {number} */ x) => {
    const nearest = xsSorted.reduce((best, value) => Math.abs(value - x) < Math.abs(best - x) ? value : best, xsSorted[0]);
    cross.setAttribute('x1', String(sx(nearest))); cross.setAttribute('x2', String(sx(nearest))); cross.setAttribute('visibility', 'visible');
    const values = series.map(item => {
      const sorted = [...item.points].sort((a, b) => a[0] - b[0]);
      const at = kind === 'step' ? sorted.filter(point => point[0] <= nearest).at(-1) : sorted.find(point => point[0] === nearest);
      return at ? `${item.name} ${formatValue(at[1], unit)}` : null;
    }).filter(Boolean);
    readout.textContent = `${formatX(nearest, time, xMax - xMin)} · ${values.join(' · ')}`;
    readout.hidden = false;
    return xsSorted.indexOf(nearest);
  };
  const hide = () => { cross.setAttribute('visibility', 'hidden'); readout.hidden = true; };
  let cursor = xsSorted.length - 1;
  root.addEventListener('pointermove', event => {
    const box = root.getBoundingClientRect();
    const x = xMin + ((event.clientX - box.left) / box.width * width - pad.left) / plotW * (xMax - xMin);
    cursor = show(x);
  });
  root.addEventListener('pointerleave', hide);
  root.setAttribute('tabindex', '0');
  root.addEventListener('focus', () => { cursor = show(xsSorted[cursor]); });
  root.addEventListener('blur', hide);
  root.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    cursor = Math.max(0, Math.min(xsSorted.length - 1, cursor + (event.key === 'ArrowRight' ? 1 : -1)));
    show(xsSorted[cursor]);
  });
  figure.append(root, readout);
  if (series.length > 1) {
    const legend = el('ul', undefined, 'viz-legend');
    series.forEach((item, index) => {
      const entry = el('li');
      const swatch = el('span', undefined, 'viz-swatch'); swatch.style.background = colors[index % colors.length];
      if (dashed.includes(item.name)) swatch.classList.add('viz-dashed');
      entry.append(swatch, document.createTextNode(item.name));
      legend.append(entry);
    });
    figure.append(legend);
  }
  const caption = el('figcaption', label, 'viz-caption');
  figure.append(caption);
  if (table) {
    const details = el('details', undefined, 'viz-table');
    details.append(el('summary', 'Show data table'));
    details.addEventListener('toggle', () => {
      if (!details.open || details.querySelector('table')) return;
      const tableEl = el('table'), head = el('tr');
      head.append(el('th', time ? 'Time' : 'x'), ...series.map(item => el('th', item.name)));
      tableEl.append(head);
      for (const x of xsSorted.slice(-50)) {
        const row = el('tr');
        row.append(el('td', formatX(x, time, xMax - xMin)), ...series.map(item => el('td', (() => { const hit = item.points.find(point => point[0] === x); return hit ? formatValue(hit[1], unit) : '—'; })())));
        tableEl.append(row);
      }
      details.append(tableEl);
    });
    figure.append(details);
  }
  return figure;
}

/**
 * Remaining work as a step line against total scope (dashed).
 * @param {readonly { readonly at: number, readonly remaining: number, readonly scope: number }[]} points
 * @param {{ width?: number, height?: number }} [options]
 */
export function renderBurndown(points, { width, height = 170 } = {}) {
  ensureStyle();
  if (!points.length) return renderChart({ title: 'Burn-down', series: [] });
  const last = /** @type {(typeof points)[number]} */ (points.at(-1));
  const series = [
    { name: 'Remaining', points: points.map(/** @returns {ChartPoint} */ point => [point.at, point.remaining]) },
    { name: 'Scope', points: points.map(/** @returns {ChartPoint} */ point => [point.at, point.scope]) },
  ];
  return renderChart({ title: 'Burn-down', series, kind: 'step', width, height, yMin: 0, dashed: ['Scope'],
    summary: `Burn-down: ${formatValue(last.remaining)} of ${formatValue(last.scope)} planned units remain` });
}

/**
 * A tiny trend line for a metric tile (decorative; the tile states the value in text).
 * @param {readonly ChartPoint[]} points
 * @param {{ color?: string }} [options]
 */
export function renderSparkline(points, { color = 'var(--ds-series-1)' } = {}) {
  ensureStyle();
  const root = svg('svg', { viewBox: '0 0 120 32', 'aria-hidden': 'true', class: 'viz-spark', preserveAspectRatio: 'none' });
  if (points.length < 2) return root;
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${((p[0] - x0) / ((x1 - x0) || 1)) * 118 + 1},${31 - ((p[1] - y0) / ((y1 - y0) || 1)) * 30}`).join('');
  root.append(svg('path', { d, fill: 'none', stroke: color, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke', 'stroke-linejoin': 'round' }));
  return root;
}

const STYLE = String.raw`
.viz{margin:0;min-width:0}.viz-svg{display:block;width:100%;height:auto;overflow:visible;touch-action:pan-y}
.viz-svg:focus-visible{outline:3px solid var(--ds-accent);outline-offset:3px;border-radius:6px}
.viz-grid line{stroke:var(--ds-line);stroke-width:1;vector-effect:non-scaling-stroke}.viz-grid text{fill:var(--ds-muted);font-size:11px}
.viz-cross{stroke:var(--ds-muted);stroke-width:1;stroke-dasharray:3 3;vector-effect:non-scaling-stroke}
.viz-readout{font-size:.85rem;color:var(--ds-muted);min-height:1.3em;font-variant-numeric:tabular-nums}
.viz-legend{display:flex;flex-wrap:wrap;gap:.35rem 1rem;list-style:none;margin:.4rem 0 0;padding:0;font-size:.85rem;color:var(--ds-muted)}
.viz-legend li{display:flex;align-items:center;gap:.4rem}.viz-swatch{width:14px;height:3px;border-radius:2px;display:inline-block}
.viz-swatch.viz-dashed{background:repeating-linear-gradient(90deg,var(--ds-muted) 0 4px,transparent 4px 7px)!important}
.viz-caption{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.viz-empty{color:var(--ds-muted);margin:.5rem 0}
.viz-table summary{cursor:pointer;color:var(--ds-muted);font-size:.85rem;margin-top:.4rem}.viz-table table{border-collapse:collapse;font-size:.85rem;margin-top:.4rem;font-variant-numeric:tabular-nums}
.viz-table th,.viz-table td{padding:.2rem .6rem;border-bottom:1px solid var(--ds-line);text-align:right}.viz-table th:first-child,.viz-table td:first-child{text-align:left}
.viz-spark{width:100%;height:32px;display:block}
`;
const ensureStyle = () => useStyle('viz-style', STYLE);
