import { api, usePoll } from "../api";
import { fmtPct, fmtPrice, fmtTime } from "../format";
import { DirChip, EmptyState, ErrorBanner, Panel, Skeleton } from "../components/bits";

const favorable = (direction: string, fwd: number | null | undefined): boolean | null => {
  if (fwd == null) return null;
  if (direction === "short") return fwd < 0;
  if (direction === "long") return fwd > 0;
  return null;
};

export default function Signals() {
  const { data, error, loading, refetch } = usePoll(() => api.signals(), 30_000);

  if (loading && !data) return <Skeleton rows={6} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;
  const rows = data?.signals ?? [];

  return (
    <Panel title="Signal log" flush
      right={<span className="caption">Next-close move is a crude check — validate on paper over weeks</span>}>
      {rows.length ? (
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr><th>Time (UTC)</th><th>Symbol</th><th>Signal</th><th className="r">Score</th><th className="r">At signal</th><th className="r">Next close</th><th className="r">Move %</th><th>Verdict</th></tr>
            </thead>
            <tbody>
              {rows.map((s, i) => {
                const fav = favorable(s.direction, s.fwd_move_pct);
                return (
                  <tr key={i}>
                    <td className="mono muted">{fmtTime(s.ts_ms)}</td>
                    <td>{s.symbol}</td>
                    <td style={{ whiteSpace: "normal", minWidth: 240 }}>
                      <DirChip kind={s.kind} direction={s.direction} />
                      <div className="caption" style={{ marginTop: 4 }}>{s.reasons.join("; ")}</div>
                    </td>
                    <td className="r mono">{Math.round(s.score)}</td>
                    <td className="r mono">{fmtPrice(s.price_at_signal)}</td>
                    <td className="r mono">{fmtPrice(s.next_close)}</td>
                    <td className="r mono" style={{ color: fav == null ? "var(--text-2)" : fav ? "var(--up)" : "var(--down)" }}>
                      {fmtPct(s.fwd_move_pct)}
                    </td>
                    <td>{fav == null ? <span className="muted">—</span> : (
                      <span className={`chip ${fav ? "chip-long" : "chip-short"}`}>{fav ? "supported" : "against"}</span>
                    )}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState title="No signals fired yet">
          Fade signals need retail crowding extremes; sweeps need a 15m rejection wick. Fired signals appear here
          automatically as the collector runs — this log is your paper-validation record.
        </EmptyState>
      )}
    </Panel>
  );
}
