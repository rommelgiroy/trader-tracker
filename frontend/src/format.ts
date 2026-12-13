export const fmtPrice = (v?: number | null): string => {
  if (v == null || Number.isNaN(v)) return "—";
  const dec = Math.abs(v) >= 1000 ? 0 : Math.abs(v) >= 100 ? 1 : 2;
  return `${v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
};

export const fmtNum = (v?: number | null, dec = 2): string => {
  if (v == null || Number.isNaN(v)) return "—";
  return v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
};

export const fmtCompact = (v?: number | null): string => {
  if (v == null || Number.isNaN(v)) return "—";
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
};

export const fmtUsd = (v?: number | null): string => {
  if (v == null || Number.isNaN(v)) return "—";
  return `$${Math.round(v).toLocaleString("en-US")}`;
};

export const fmtPct = (v?: number | null, dec = 2): string =>
  v == null || Number.isNaN(v) ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(dec)}%`;

export const fmtTime = (tsMs?: number | null): string => {
  if (!tsMs) return "—";
  const d = new Date(tsMs);
  return d.toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
  });
};

export const fmtClock = (tsMs?: number | null): string => {
  if (!tsMs) return "—";
  return new Date(tsMs).toLocaleTimeString("en-US", { hour12: false, timeZone: "UTC" });
};

export const scoreColor = (score: number): string => {
  if (score >= 65) return "var(--down)";
  if (score >= 40) return "var(--warn)";
  return "var(--text-3)";
};
