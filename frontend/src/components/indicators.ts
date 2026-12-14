/** Indicator math for the candle chart: EMA (SMA-seeded), RSI (Wilder), ATR (Wilder).
 * Each returns an array aligned with the input, null during warmup. */

export function smaSeries(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    out[i] = i >= period - 1 ? sum / period : null;
  }
  return out;
}

export interface BollingerPoint { mid: number; upper: number; lower: number }

/** Bollinger Bands (SMA ± mult × population stdev) aligned per bar. */
export function bollingerSeries(closes: number[], period = 20, mult = 2): Array<BollingerPoint | null> {
  const out: Array<BollingerPoint | null> = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const mid = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) sq += (closes[j] - mid) ** 2;
    const sd = Math.sqrt(sq / period);
    out[i] = { mid, upper: mid + mult * sd, lower: mid - mult * sd };
  }
  return out;
}

export interface MacdPoint { macd: number; signal: number; hist: number }

/** MACD (fast EMA − slow EMA, signal EMA of macd) aligned per bar. */
export function macdSeries(closes: number[], fast = 12, slow = 26, signalPeriod = 9): Array<MacdPoint | null> {
  const out: Array<MacdPoint | null> = new Array(closes.length).fill(null);
  const emaF = emaSeries(closes, fast);
  const emaS = emaSeries(closes, slow);
  const macdRaw: Array<number | null> = closes.map((_, i) => (emaF[i] != null && emaS[i] != null ? (emaF[i] as number) - (emaS[i] as number) : null));
  const seedIdx = macdRaw.findIndex((v) => v != null);
  if (seedIdx < 0) return out;
  const k = 2 / (signalPeriod + 1);
  let signal = macdRaw[seedIdx] as number;
  for (let i = seedIdx; i < closes.length; i++) {
    const m = macdRaw[i];
    if (m == null) continue;
    signal = i === seedIdx ? m : m * k + signal * (1 - k);
    out[i] = { macd: m, signal, hist: m - signal };
  }
  return out;
}

export function emaSeries(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsiSeries(closes: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  const toRsi = (g: number, l: number) => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l));
  out[period] = toRsi(gain, loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = toRsi(gain, loss);
  }
  return out;
}

export interface Hlc { high: number; low: number; close: number; }

/** VWAP anchored to the UTC day (typical price weighted by volume). Needs volume + ts. */
export function vwapSeries(candles: Array<Hlc & { ts_ms: number; volume: number }>): (number | null)[] {
  const out: (number | null)[] = new Array(candles.length).fill(null);
  let pv = 0, vol = 0, day = -1;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const d = Math.floor(c.ts_ms / 86_400_000);
    if (d !== day) { day = d; pv = 0; vol = 0; }
    const tp = (c.high + c.low + c.close) / 3;
    pv += tp * (c.volume || 0);
    vol += c.volume || 0;
    out[i] = vol > 0 ? pv / vol : tp;
  }
  return out;
}

export interface SupertrendPoint { line: number; trend: 1 | -1 | null }

/** Supertrend (period, multiplier) on the Wilder ATR: band + direction per bar. */
export function supertrendSeries(candles: Hlc[], period = 7, mult = 3): Array<SupertrendPoint | null> {
  const out: Array<SupertrendPoint | null> = new Array(candles.length).fill(null);
  if (candles.length < period) return out;
  const atr = atrSeries(candles, period);
  let prevUpper = Infinity, prevLower = -Infinity, trend: 1 | -1 | null = null;
  for (let i = 0; i < candles.length; i++) {
    const a = atr[i];
    if (a == null) continue;
    const c = candles[i];
    const hl2 = (c.high + c.low) / 2;
    const basicUpper = hl2 + mult * a;
    const basicLower = hl2 - mult * a;
    const finalUpper = (basicUpper < prevUpper || c.close > prevUpper) ? basicUpper : prevUpper;
    const finalLower = (basicLower > prevLower || c.close < prevLower) ? basicLower : prevLower;
    if (trend == null) trend = c.close >= hl2 ? 1 : -1;
    else if (trend === 1 && c.close < finalLower) trend = -1;
    else if (trend === -1 && c.close > finalUpper) trend = 1;
    const line = trend === 1 ? finalLower : finalUpper;
    out[i] = { line, trend };
    prevUpper = finalUpper;
    prevLower = finalLower;
  }
  return out;
}

export function atrSeries(candles: Hlc[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  const tr = (i: number) => {
    const c = candles[i], p = candles[i - 1];
    return Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
  };
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr(i);
  let prev = sum / period;
  out[period] = prev;
  for (let i = period + 1; i < candles.length; i++) {
    prev = (prev * (period - 1) + tr(i)) / period;
    out[i] = prev;
  }
  return out;
}
