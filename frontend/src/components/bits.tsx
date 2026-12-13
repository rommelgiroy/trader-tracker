import type { ReactNode } from "react";
import { scoreColor } from "../format";

export function Panel({ title, right, children, flush }: { title?: string; right?: ReactNode; children: ReactNode; flush?: boolean }) {
  return (
    <section className="panel">
      {title && (
        <div className="panel-head">
          <span className="panel-title">{title}</span>
          {right}
        </div>
      )}
      <div className={flush ? "panel-body flush" : "panel-body"}>{children}</div>
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: string; tone?: "up" | "down" }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className={`stat-value${tone ? ` ${tone}` : ""}`}>{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function DirChip({ kind, direction, score }: { kind?: string; direction: string; score?: number }) {
  const cls = direction === "long" ? "chip-long" : direction === "short" ? "chip-short" : "";
  const label = kind ? `${kind} → ${direction}` : direction === "neutral" ? "neutral" : `→ ${direction}`;
  return <span className={`chip ${cls}`}>{label}{score != null ? ` · ${Math.round(score)}` : ""}</span>;
}

export function ScoreBar({ score }: { score: number }) {
  const color = scoreColor(score);
  return (
    <span className="scorewrap">
      <span className="scorebar"><div style={{ width: `${Math.max(0, Math.min(100, score))}%`, background: color }} /></span>
      <span className="score-num" style={{ color }}>{Math.round(score)}</span>
    </span>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="banner banner-error" role="alert">
      <span>Couldn’t load this data ({message}). The collector may still be running — check Collector Health in Overview.</span>
      {onRetry && <button className="btn" onClick={onRetry}>Retry</button>}
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}

export function Skeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-label="Loading" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="skeleton pulse" style={{ height: 34, width: `${100 - i * 6}%` }} />
      ))}
    </div>
  );
}
