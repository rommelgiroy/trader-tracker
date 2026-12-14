import { useEffect, useRef, useState } from "react";
import type { BookStreamMessage, OrderBookData, TapeTrade } from "./api";

export type StreamStatus = "connecting" | "live" | "stale" | "reconnecting" | "unavailable";

export interface BookStreamState {
  book: OrderBookData | null;
  trades: TapeTrade[];
  status: StreamStatus;
  /** epoch ms of the last book/trade message (null until first live book) */
  lastMsgAt: number | null;
}

const FLUSH_MS = 100;          // render at ~10fps no matter how chatty the socket is
const STALE_MS = 3_000;        // no live message for this long -> stale (UI falls back)
const MAX_TAPE = 600;

/**
 * Subscribes to the backend DOM relay (/ws/orderbook, Binance USDM).
 * Incoming books/trades are buffered in refs and flushed to state every
 * FLUSH_MS so a busy BTC book doesn't thrash React renders. `now` ticks
 * so callers can age the stream and swap in the REST fallback snapshot.
 * Auto-reconnects with a fixed 2s retry; cleans up on symbol/venue change.
 */
export function useOrderBookStream(symbol: string, venue: string, enabled: boolean): BookStreamState & { now: number } {
  const [book, setBook] = useState<OrderBookData | null>(null);
  const [trades, setTrades] = useState<TapeTrade[]>([]);
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [lastMsgAt, setLastMsgAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const pendingBook = useRef<OrderBookData | null>(null);
  const pendingTrades = useRef<TapeTrade[]>([]);
  const lastMsgAtRef = useRef<number | null>(null);
  lastMsgAtRef.current = lastMsgAt;

  useEffect(() => { setNow(Date.now()); }, []);

  useEffect(() => {
    setBook(null);
    setTrades([]);
    setLastMsgAt(null);
    pendingBook.current = null;
    pendingTrades.current = [];
    if (!enabled) {
      setStatus("unavailable");
      return;
    }
    setStatus("connecting");
    let disposed = false;
    let ws: WebSocket | null = null;
    let retry: number | undefined;

    const flush = window.setInterval(() => {
      // Only touch state when something actually arrived — an unconditional
      // setNow here re-rendered consuming windows at 10fps even when idle.
      if (pendingBook.current || pendingTrades.current.length) {
        setNow(Date.now());
      }
      if (pendingBook.current) {
        setBook(pendingBook.current);
        pendingBook.current = null;
      }
      if (pendingTrades.current.length) {
        const incoming = pendingTrades.current;
        pendingTrades.current = [];
        setTrades((prev) => [...incoming, ...prev].slice(0, MAX_TAPE));
      }
    }, FLUSH_MS);

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      const url = `${proto}://${window.location.host}/ws/orderbook?symbol=${encodeURIComponent(symbol)}&venue=${encodeURIComponent(venue)}`;
      ws = new WebSocket(url);
      ws.onmessage = (ev) => {
        let msg: BookStreamMessage;
        try { msg = JSON.parse(ev.data) as BookStreamMessage; } catch { return; }
        if (msg.type === "book") {
          pendingBook.current = msg.book;
          const t = Date.now();
          setLastMsgAt(t);
          setStatus("live");
        } else if (msg.type === "trades") {
          pendingTrades.current.push(...msg.trades);
          setLastMsgAt(Date.now());
        } else if (msg.type === "status") {
          if (msg.state === "reconnecting" || msg.state === "resync") setStatus("reconnecting");
          else if (msg.state === "syncing") setStatus((s) => (s === "live" ? s : "connecting"));
        }
      };
      ws.onclose = () => {
        if (disposed) return;
        setStatus("reconnecting");
        retry = window.setTimeout(connect, 2_000);
      };
      ws.onerror = () => { try { ws?.close(); } catch { /* close follows */ } };
    };
    connect();

    const staleWatcher = window.setInterval(() => {
      setNow(Date.now());
      setStatus((s) => {
        if (s === "live" && lastMsgAtRef.current != null && Date.now() - lastMsgAtRef.current > STALE_MS) return "stale";
        return s;
      });
    }, 500);

    return () => {
      disposed = true;
      window.clearInterval(flush);
      window.clearInterval(staleWatcher);
      if (retry) window.clearTimeout(retry);
      try { ws?.close(); } catch { /* already closed */ }
    };
  }, [symbol, venue, enabled]);

  return { book, trades, status, lastMsgAt, now };
}
