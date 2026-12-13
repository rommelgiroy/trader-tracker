"""Entry-hit alerts for saved trade plans.

A saved plan (#id in trade_plans) is watched by the collector each cycle: when
the latest price returns to the plan's entry zone after having moved away, an
`entry_hit` alert is stored (and surfaced in the UI bell/toast).

Zone/state machine per plan (state persisted in alert_state):
- Zone = entry_price ± ZONE_FRACTION × risk_distance (the planner's entry
  zone is ±0.25×ATR, which isn't stored on the plan row; risk_distance is
  ~1-2×ATR after the floor/multiplier, so 0.25×risk is the closest stored proxy).
- First sight of a plan only initializes state (alerted=1 if already in-zone —
  a plan is normally created AT its entry price, so firing then would be noise;
  alerted=0 if created for a limit entry away from market).
- Armed (alerted=0) + price enters zone -> fire alert, alerted=1.
- Alerted + price moves beyond REARM_MULT zones from entry -> re-arm (alerted=0).
"""
from __future__ import annotations

ZONE_FRACTION = 0.25   # zone half-width as a fraction of risk_distance
REARM_MULT = 2.0       # re-arm when |price-entry| exceeds this many zone widths


def entry_tolerance(plan: dict) -> float:
    """Zone half-width in price units for a saved plan row."""
    risk = plan.get("risk_distance") or 0.0
    entry = plan.get("entry_price") or 0.0
    tol = ZONE_FRACTION * risk
    return tol if tol > 0 else entry * 0.0025  # fallback: 0.25% of entry


def check_entry_alerts(store, prices: dict[str, float], now_ms: int,
                       limit_plans: int = 200) -> list[dict]:
    """Evaluate entry hits for saved plans against latest prices {symbol: price}.
    Returns the alerts fired this call (also persisted via store.insert_alert)."""
    fired: list[dict] = []
    for plan in store.plans_for_watch(limit=limit_plans):
        symbol = plan.get("symbol")
        price = prices.get(symbol) if symbol else None
        entry = plan.get("entry_price")
        if price is None or not entry:
            continue
        tol = entry_tolerance(plan)
        key = f"plan:{plan['id']}:entry"
        in_zone = abs(price - entry) <= tol
        state = store.get_alert_state(key)
        if state is None:
            # first sight: initialize without firing (see module docstring)
            store.set_alert_state(key, in_zone, now_ms)
            continue
        if not state["alerted"] and in_zone:
            direction = plan.get("direction") or ""
            alert = {
                "ts_ms": int(now_ms),
                "plan_id": plan["id"],
                "symbol": symbol,
                "kind": "entry_hit",
                "direction": direction,
                "level_price": float(entry),
                "trigger_price": float(price),
                "message": (f"{symbol} {direction} entry hit: price {price:g} reached "
                            f"plan #{plan['id']} entry {entry:g}"),
                "dedupe_key": f"plan:{plan['id']}:entry_hit:{int(now_ms) // 60_000}",
            }
            if store.insert_alert(alert):
                fired.append(alert)
            store.set_alert_state(key, True, now_ms)
        elif state["alerted"] and abs(price - entry) > REARM_MULT * tol:
            store.set_alert_state(key, False, now_ms)
    return fired
