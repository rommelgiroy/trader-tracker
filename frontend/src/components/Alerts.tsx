import { useEffect, useRef, useState } from "react";
import { api, usePoll, type AlertRow } from "../api";
import { fmtClock, fmtPrice } from "../format";
import { BellIcon } from "./Icon";

/** Entry-hit alerts bell: polls /api/alerts, badges unread count, toasts new
 * alerts (once per id per session) and mirrors them to browser Notifications
 * when permission has been granted (requested on first bell click). */
export default function AlertsBell({ onOpenPlanner }: { onOpenPlanner: () => void }) {
  const q = usePoll(() => api.alerts(), 20_000);
  const [open, setOpen] = useState(false);
  const [toasts, setToasts] = useState<AlertRow[]>([]);
  const seenRef = useRef<Set<number> | null>(null);

  useEffect(() => {
    if (!q.data) return;
    const rows = q.data.alerts;
    if (seenRef.current === null) {
      seenRef.current = new Set(rows.map((a) => a.id)); // first load: no toast spam for history
      return;
    }
    const fresh = rows.filter((a) => !seenRef.current!.has(a.id) && a.read_at_ms == null);
    rows.forEach((a) => seenRef.current!.add(a.id));
    if (!fresh.length) return;
    setToasts((t) => [...fresh, ...t].slice(0, 4));
    fresh.forEach((a) => {
      if ("Notification" in window && Notification.permission === "granted") {
        try { new Notification("Trader Tracker — entry hit", { body: a.message ?? `${a.symbol} entry hit` }); } catch { /* noop */ }
      }
      window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== a.id)), 20_000);
    });
  }, [q.data]);

  const alerts = q.data?.alerts ?? [];
  const unread = q.data?.unread ?? 0;

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && "Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => undefined);
    }
  };

  const markRead = async (ids?: number[]) => {
    try { await api.markAlertsRead(ids); q.refetch(); } catch { /* next poll resyncs */ }
  };

  const openAlert = (a: AlertRow) => {
    setOpen(false);
    setToasts((t) => t.filter((x) => x.id !== a.id));
    if (a.read_at_ms == null) void markRead([a.id]);
    onOpenPlanner();
  };

  return (
    <>
      <div className="alerts-wrap">
        <button className="btn btn-icon alerts-bell" onClick={toggle} aria-label="Entry-hit alerts" title="Plan entry-hit alerts">
          <BellIcon />
          {unread > 0 && <span className="alert-badge">{unread > 99 ? "99+" : unread}</span>}
        </button>
        {open && (
          <>
            <div className="alerts-backdrop" onClick={() => setOpen(false)} />
            <div className="alerts-panel" role="menu" aria-label="Alerts">
              <div className="alerts-panel-head">
                <strong>Entry-hit alerts</strong>
                {unread > 0 && (
                  <button className="btn" onClick={() => void markRead()}>Mark all read</button>
                )}
              </div>
              {alerts.length === 0 ? (
                <div className="alerts-empty">
                  No alerts yet. Save a plan in Trade Planner — you'll be alerted when price returns to its entry zone.
                </div>
              ) : (
                <ul className="alerts-list">
                  {alerts.map((a) => (
                    <li key={a.id}>
                      <button className={`alert-item${a.read_at_ms == null ? " is-unread" : ""}`} onClick={() => openAlert(a)}>
                        <span className="alert-item-msg">{a.message ?? `${a.symbol} entry hit @ ${fmtPrice(a.level_price ?? a.trigger_price)}`}</span>
                        <span className="alert-item-time">{fmtClock(a.ts_ms)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
      <div className="alert-toasts" aria-live="polite">
        {toasts.map((a) => (
          <button key={a.id} className="alert-toast" onClick={() => openAlert(a)}>
            <strong>Entry hit — {a.symbol}</strong>
            <span>{a.message ?? ""}</span>
          </button>
        ))}
      </div>
    </>
  );
}
