// The NAV scale: where the fund's price is, and where a loan against it gets liquidated.
// One horizontal axis in dollars; the zone below the liquidation price is shaded.
import { useEffect, useRef, useState } from 'react';
import { price } from '../lib/format.js';

const PAD = 24;

/**
 * marks: [{ value (7-dec bigint), label, tone: 'nav'|'risk'|'muted'|'past' }]
 * danger: 7-dec bigint; everything below is shaded as "liquidatable".
 */
export default function NavLadder({ marks, danger, caption }) {
  // Draw at the container's real width so the labels keep their size on phones.
  const ref = useRef(null);
  const [W, setW] = useState(720);
  useEffect(() => {
    if (!ref.current) return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  const narrow = W < 520;
  const values = marks.map((m) => Number(m.value) / 1e7).filter((v) => Number.isFinite(v));
  if (danger) values.push(Number(danger) / 1e7);
  if (values.length === 0) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = Math.max(hi - lo, 0.1);
  const min = Math.max(0, lo - span * 0.25);
  const max = hi + span * 0.25;
  const x = (v) => PAD + ((v - min) / (max - min)) * (W - 2 * PAD);
  const ticks = niceTicks(min, max, narrow ? 4 : 6);
  const dangerX = danger ? x(Number(danger) / 1e7) : null;

  // Labels above the axis go in the first row where they don't overlap a neighbour.
  const rowEnds = [];
  const placed = [...marks]
    .map((m) => ({ ...m, px: x(Number(m.value) / 1e7) }))
    .sort((p, q) => p.px - q.px)
    .map((m) => {
      const width = `${m.label} ${price(m.value)}`.length * 7.4;
      const anchor = m.px > W - width / 2 - PAD ? 'end' : m.px < width / 2 + PAD ? 'start' : 'middle';
      const left = anchor === 'start' ? m.px : anchor === 'end' ? m.px - width : m.px - width / 2;
      let row = rowEnds.findIndex((end) => left > end + 12);
      if (row === -1) row = rowEnds.length;
      rowEnds[row] = left + width;
      return { ...m, anchor, row };
    });
  const rows = Math.max(1, rowEnds.length);
  const axisY = 34 + rows * 18;
  const height = axisY + 70;

  return (
    <figure className="ladder" ref={ref}>
      <svg viewBox={`0 0 ${W} ${height}`} width={W} height={height} role="img" aria-label={marks.map((m) => `${m.label} ${price(m.value)}`).join(', ')}>
        {dangerX !== null && (
          <g>
            <rect x={PAD} y={axisY - 10} width={Math.max(0, dangerX - PAD)} height={20} className="ladder-danger" />
            <text x={PAD} y={axisY + 58} className="ladder-zone">Liquidation zone</text>
          </g>
        )}
        <line x1={PAD} x2={W - PAD} y1={axisY} y2={axisY} className="ladder-axis" />
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={axisY - 4} y2={axisY + 4} className="ladder-tick" />
            <text x={x(t)} y={axisY + 34} textAnchor="middle" className="ladder-tick-label">${t.toFixed(2)}</text>
          </g>
        ))}
        {placed.map((m) => {
          const ty = 16 + m.row * 18;
          return (
            <g key={m.label} className={`ladder-mark ${m.tone}`}>
              <line x1={m.px} x2={m.px} y1={ty + 6} y2={axisY + 10} />
              <circle cx={m.px} cy={axisY} r={m.tone === 'nav' ? 6 : 4} />
              <text x={m.px} y={ty} textAnchor={m.anchor}>
                {m.label} {price(m.value)}
              </text>
            </g>
          );
        })}
      </svg>
      {caption && <figcaption>{caption}</figcaption>}
    </figure>
  );
}

function niceTicks(min, max, n) {
  const raw = (max - min) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(Number(v.toFixed(6)));
  return out;
}
