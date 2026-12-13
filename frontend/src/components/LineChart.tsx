import { useEffect, useMemo, useRef, useState } from "react";
import { fmtTime } from "../format";

export interface LineSeries { name: string; color: string; values: (number | null)[]; }

interface Props {
  series: LineSeries[];
  times: number[];
  height?: number;
  baseline?: number;
  valueFormat?: (v: number) => string;
}

const PAD_L = 6, PAD_R = 10, PAD_T = 10, PAD_B = 22;

/** Lightweight SVG multi-line chart with hover crosshair + tooltip. */
export default function LineChart({ series, times, height = 180, baseline, valueFormat = (v) => v.toFixed(2) }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [width, setWidth] = useState(640);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 640));
    ro.observe(el);
    setWidth(el.clientWidth || 640);
    return () => ro.disconnect();
  }, []);

  const { paths, min, max, xAt, yAt } = useMemo(() => {
    const vals = series.flatMap((s) => s.values.filter((v): v is number => v != null));
    let lo = vals.length ? Math.min(...vals) : 0;
    let hi = vals.length ? Math.max(...vals) : 1;
    if (baseline != null) { lo = Math.min(lo, baseline); hi = Math.max(hi, baseline); }
    if (lo === hi) { lo -= 0.5; hi += 0.5; }
    const span = (hi - lo) * 0.12;
    lo -= span; hi += span;
    const W = width, H = height;
    const xAt = (i: number, n: number) => PAD_L + (n <= 1 ? 0 : (i / (n - 1)) * (W - PAD_L - PAD_R));
    const yAt = (v: number) => PAD_T + (1 - (v - lo) / (hi - lo)) * (H - PAD_T - PAD_B);
    const paths = series.map((s) => {
      const pts: string[] = [];
      s.values.forEach((v, i) => {
        if (v == null) return;
        pts.push(`${pts.length ? "L" : "M"}${xAt(i, s.values.length).toFixed(1)},${yAt(v).toFixed(1)}`);
      });
      return pts.join(" ");
    });
    return { paths, min: lo, max: hi, xAt, yAt };
  }, [series, width, height, baseline]);

  const n = times.length;
  const onMove = (e: React.MouseEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (!n) return;
    const ratio = (e.clientX - rect.left - PAD_L) / Math.max(1, rect.width - PAD_L - PAD_R);
    setHover(Math.max(0, Math.min(n - 1, Math.round(ratio * (n - 1)))));
  };

  const hoverVals = hover != null
    ? series.map((s) => ({ name: s.name, color: s.color, v: s.values[hover] })).filter((x) => x.v != null)
    : [];

  return (
    <div className="chart-box" ref={ref} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
      <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Line chart">
        {baseline != null && (
          <line x1={PAD_L} x2={width - PAD_R} y1={yAt(baseline)} y2={yAt(baseline)} stroke="#2e3947" strokeDasharray="4 4" />
        )}
        {[0.25, 0.5, 0.75].map((f) => {
          const v = min + (max - min) * f;
          return (
            <g key={f}>
              <line x1={PAD_L} x2={width - PAD_R} y1={yAt(v)} y2={yAt(v)} stroke="#1d242f" />
              <text x={width - PAD_R} y={yAt(v) - 3} textAnchor="end" fontSize="10" fill="#5f6b7a" fontFamily="IBM Plex Mono, monospace">
                {valueFormat(v)}
              </text>
            </g>
          );
        })}
        {paths.map((d, i) => (
          <path key={i} d={d} fill="none" stroke={series[i].color} strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {hover != null && n > 0 && (
          <g>
            <line x1={xAt(hover, n)} x2={xAt(hover, n)} y1={PAD_T} y2={height - PAD_B} stroke="#2e3947" />
            {series.map((s, i) => {
              const v = s.values[hover];
              return v != null ? <circle key={i} cx={xAt(hover, n)} cy={yAt(v)} r="3.5" fill={s.color} stroke="#0b0d10" strokeWidth="1.5" /> : null;
            })}
          </g>
        )}
        {n > 0 && (
          <>
            <text x={PAD_L} y={height - 6} fontSize="10" fill="#5f6b7a">{fmtTime(times[0])}</text>
            <text x={width - PAD_R} y={height - 6} textAnchor="end" fontSize="10" fill="#5f6b7a">{fmtTime(times[n - 1])}</text>
          </>
        )}
      </svg>
      {hover != null && hoverVals.length > 0 && (
        <div className="chart-tip" style={{ left: `${Math.min(78, Math.max(2, (hover / Math.max(1, n - 1)) * 100 - 8))}%`, top: 8 }}>
          <div style={{ color: "var(--text-3)", marginBottom: 4 }}>{fmtTime(times[hover])} UTC</div>
          {hoverVals.map((x) => (
            <div key={x.name} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
              <span style={{ color: x.color }}>{x.name}</span>
              <span className="mono">{valueFormat(x.v as number)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
