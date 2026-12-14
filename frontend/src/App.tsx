import { useEffect, useState, type ReactElement } from "react";
import { api, triggerRefresh, usePoll, type Signal } from "./api";
import { fmtTime } from "./format";
import { ActivityIcon, BookIcon, CandleIcon, CrosshairIcon, GridIcon, HeatIcon, HistoryIcon, RankIcon, RefreshIcon } from "./components/Icon";
import Overview from "./views/Overview";
import TopTen from "./views/TopTen";
import Backtest from "./views/Backtest";
import DeepDive from "./views/DeepDive";
import Planner from "./views/Planner";
import OrderBook from "./views/OrderBook";
import Heatmap from "./views/Heatmap";
import Signals from "./views/Signals";
import AlertsBell from "./components/Alerts";

type View = "overview" | "top10" | "symbol" | "planner" | "orderbook" | "heatmap" | "backtest" | "signals";

const NAV: Array<{ id: View; label: string; icon: (p: { size?: number }) => ReactElement; hint: string }> = [
  { id: "overview", label: "Overview", icon: GridIcon, hint: "Crowding, divergence, collector status" },
  { id: "top10", label: "Top 10", icon: RankIcon, hint: "Ranked majors by open interest, volume, fade score" },
  { id: "symbol", label: "Symbol", icon: CandleIcon, hint: "Price, positioning flows, live signals" },
  { id: "planner", label: "Trade Planner", icon: CrosshairIcon, hint: "Entry, stop, targets, size" },
  { id: "orderbook", label: "Order Book", icon: BookIcon, hint: "Live depth, spread, imbalance and walls" },
  { id: "heatmap", label: "Liquidity Heatmap", icon: HeatIcon, hint: "CoinGlass-style estimated liquidation heat + pools" },
  { id: "backtest", label: "Backtest", icon: HistoryIcon, hint: "Causal backtest of the fade/sweep strategy over stored history" },
  { id: "signals", label: "Signal Log", icon: ActivityIcon, hint: "Paper-validation record" },
];

export default function App() {
  const [view, setView] = useState<View>("overview");
  const [symbol, setSymbol] = useState("BTCUSDT");
  const [preset, setPreset] = useState<Signal | null>(null);
  const [now, setNow] = useState(Date.now());
  const health = usePoll(() => api.health(), 60_000);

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
  const showSymbol = view !== "overview" && view !== "signals";

  return (
    <div className="shell">
      <aside className="rail">
        <div className="wordmark">
          <div className="wordmark-name">Trader Tracker</div>
          <div className="wordmark-sub">Perp positioning</div>
        </div>
        <nav className="nav" aria-label="Views">
          {NAV.map((n) => {
            const Icon = n.icon;
            return (
              <button key={n.id} className={`nav-item${view === n.id ? " active" : ""}`}
                onClick={() => setView(n.id)} aria-current={view === n.id ? "page" : undefined}>
                <Icon size={16} />{n.label}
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

        {view === "overview" && <Overview symbol={symbol} setSymbol={setSymbol} goDeepDive={goDeepDive} />}
        {view === "top10" && <TopTen goDeepDive={goDeepDive} />}
        {view === "symbol" && <DeepDive symbol={symbol} planSignal={planSignal} trackedSymbols={health.data?.symbols} />}
        {view === "planner" && <Planner symbol={symbol} preset={preset} />}
        {view === "orderbook" && <OrderBook symbol={symbol} symbols={health.data?.symbols} />}
        {view === "heatmap" && <Heatmap symbol={symbol} />}
        {view === "backtest" && <Backtest />}
        {view === "signals" && <Signals />}
      </main>
    </div>
  );
}
