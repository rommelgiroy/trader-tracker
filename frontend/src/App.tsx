import { useEffect, useState, type ReactElement } from "react";
import { api, triggerRefresh, usePoll, type Signal } from "./api";
import { fmtTime } from "./format";
import { ActivityIcon, CandleIcon, CrosshairIcon, GridIcon, HeatIcon, HistoryIcon, RankIcon, RefreshIcon, TerminalIcon } from "./components/Icon";
import Overview from "./views/Overview";
import TopTen from "./views/TopTen";
import Backtest from "./views/Backtest";
import DeepDive from "./views/DeepDive";
import Planner from "./views/Planner";
import Terminal from "./views/Terminal";
import Heatmap from "./views/Heatmap";
import Signals from "./views/Signals";
import AlertsBell from "./components/Alerts";

type View = "overview" | "top10" | "symbol" | "planner" | "terminal" | "heatmap" | "backtest" | "signals";

const NAV: Array<{ id: View; label: string; icon: (p: { size?: number }) => ReactElement; hint: string }> = [
  { id: "overview", label: "Overview", icon: GridIcon, hint: "Crowding, divergence, collector status" },
  { id: "top10", label: "Top 10", icon: RankIcon, hint: "Ranked majors by open interest, volume, fade score" },
  { id: "symbol", label: "Symbol", icon: CandleIcon, hint: "Price, positioning flows, live signals" },
  { id: "planner", label: "Trade Planner", icon: CrosshairIcon, hint: "Entry, stop, targets, size" },
  { id: "terminal", label: "Terminal", icon: TerminalIcon, hint: "cScalp-style multi-window DOM + tape, paper trading" },
  { id: "heatmap", label: "Liquidity Heatmap", icon: HeatIcon, hint: "CoinGlass-style estimated liquidation heat + pools" },
  { id: "backtest", label: "Backtest", icon: HistoryIcon, hint: "Causal backtest of the fade/sweep strategy over stored history" },
  { id: "signals", label: "Signal Log", icon: ActivityIcon, hint: "Paper-validation record" },
];

const RAIL_KEY = "tt-rail-collapsed";

export default function App() {
  const [view, setView] = useState<View>("overview");
  const [symbol, setSymbol] = useState("BTCUSDT");
  const [preset, setPreset] = useState<Signal | null>(null);
  const [now, setNow] = useState(Date.now());
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try { return localStorage.getItem(RAIL_KEY) === "1"; } catch { return false; }
  });
  const health = usePoll(() => api.health(), 60_000);

  useEffect(() => {
    try { localStorage.setItem(RAIL_KEY, railCollapsed ? "1" : "0"); } catch { /* storage unavailable */ }
  }, [railCollapsed]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const sources = health.data?.sources ?? [];
  const unhealthy = sources.filter((s) => (s.latest_ok ?? (s.ok_count === s.n ? 1 : 0)) === 0).length;
  const statusDot = !health.data ? "warn" : unhealthy ? "bad" : "";

  const goDeepDive = (s: string) => { setSymbol(s); setView("symbol"); };
  const planSignal = (s: Signal) => { setPreset(s); setView("planner"); };

  const current = NAV.find((n) => n.id === view)!;
  const showSymbol = view !== "overview" && view !== "signals" && view !== "terminal";

  return (
    <div className={`shell${railCollapsed ? " rail-collapsed" : ""}`}>
      <aside className="rail">
        <div className="wordmark">
          <div className="wordmark-text">
            <div className="wordmark-name">Trader Tracker</div>
            <div className="wordmark-sub">Perp positioning</div>
          </div>
          <button type="button" className="rail-toggle"
            onClick={() => setRailCollapsed((v) => !v)}
            aria-label={railCollapsed ? "Show navigation panel" : "Hide navigation panel"}
            aria-expanded={!railCollapsed}
            title={railCollapsed ? "Show navigation panel" : "Hide navigation panel"}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {railCollapsed
                ? <path d="m9 5 7 7-7 7" />
                : <path d="m15 5-7 7 7 7" />}
            </svg>
          </button>
        </div>
        <nav className="nav" aria-label="Views">
          {NAV.map((n) => {
            const Icon = n.icon;
            return (
              <button key={n.id} className={`nav-item${view === n.id ? " active" : ""}`}
                onClick={() => setView(n.id)} aria-current={view === n.id ? "page" : undefined}
                aria-label={n.label} title={n.label}>
                <Icon size={16} /><span className="nav-label">{n.label}</span>
              </button>
            );
          })}
        </nav>
        <div className="rail-foot">
          <div className="status-line">
            <span className={`dot ${statusDot}`} />
            {health.data ? (unhealthy ? `${unhealthy} source(s) with errors` : "Collector healthy") : "Collector status…"}
          </div>
          <div style={{ marginTop: 6 }}>
            {sources.length ? `${sources.length} sources · ` : ""}
            {health.data ? `${Object.values(health.data.counts).reduce((a, b) => a + b, 0).toLocaleString()} rows` : ""}
          </div>
          <div>Not financial advice. Validate signals on paper first.</div>
        </div>
      </aside>

      <main className="main">
        {view !== "terminal" && (
        <div className="topbar">
          <div>
            <h1 className="view-title">{current.label}</h1>
            <div className="view-sub">{current.hint}</div>
          </div>
          <div className="topbar-actions">
            <span className="clock" title="Current UTC time">{fmtTime(now)} UTC</span>
            {showSymbol && (
              <select className="input" value={symbol} onChange={(e) => setSymbol(e.target.value)} aria-label="Symbol">
                {(health.data?.symbols ?? ["BTCUSDT", "ETHUSDT", "SOLUSDT"]).map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
                {(health.data?.symbols ?? ["BTCUSDT", "ETHUSDT", "SOLUSDT"]).includes(symbol) ? null : (
                  <option value={symbol}>{symbol}</option>
                )}
              </select>
            )}
            <AlertsBell onOpenPlanner={() => setView("planner")} />
            <button className="btn btn-icon" onClick={triggerRefresh} aria-label="Refresh data" title="Refresh data">
              <RefreshIcon />
            </button>
          </div>
        </div>
        )}

        {view === "overview" && <Overview symbol={symbol} setSymbol={setSymbol} goDeepDive={goDeepDive} />}
        {view === "top10" && <TopTen goDeepDive={goDeepDive} />}
        {view === "symbol" && <DeepDive symbol={symbol} planSignal={planSignal} trackedSymbols={health.data?.symbols} />}
        {view === "planner" && <Planner symbol={symbol} preset={preset} />}
        {view === "terminal" && <Terminal symbols={health.data?.symbols} />}
        {view === "heatmap" && <Heatmap symbol={symbol} />}
        {view === "backtest" && <Backtest />}
        {view === "signals" && <Signals />}
      </main>
    </div>
  );
}
