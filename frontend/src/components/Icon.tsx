/** Inline stroke icons (16px, 1.5 stroke). No emoji anywhere in the UI. */
interface IconProps { size?: number; }

const base = (size: number) => ({
  width: size, height: size, viewBox: "0 0 24 24", fill: "none",
  stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const,
});

export const GridIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></svg>
);

export const CandleIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M7 4v2M7 18v2M17 3v3M17 17v4" /><rect x="4.5" y="6" width="5" height="12" rx="1" /><rect x="14.5" y="6" width="5" height="11" rx="1" /></svg>
);

export const CrosshairIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><circle cx="12" cy="12" r="8" /><path d="M12 2v4M12 18v4M2 12h4M18 12h4" /></svg>
);

export const WavesIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M2 8c2.7 0 2.7 2.4 5.4 2.4S10.1 8 12.8 8s2.7 2.4 5.4 2.4S20.9 8 22 8" /><path d="M2 13.5c2.7 0 2.7 2.4 5.4 2.4s2.7-2.4 5.4-2.4 2.7 2.4 5.4 2.4 2.7-2.4 3.8-2.4" /></svg>
);

export const LayersIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M12 3 21 8l-9 5-9-5 9-5Z" /><path d="M3 13.5 12 18.5l9-5" /></svg>
);

export const ActivityIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M3 12h4l2.5-6 4 12L16 12h5" /></svg>
);

export const RefreshIcon = ({ size = 15 }: IconProps) => (
  <svg {...base(size)}><path d="M20 12a8 8 0 1 1-2.3-5.6" /><path d="M20 3v5h-5" /></svg>
);

export const RankIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M5 20v-6M12 20V5M19 20v-9" /><path d="M3 20h18" /></svg>
);

export const HistoryIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" /><path d="M3.5 4v4.5H8" /><path d="M12 7.5V12l3 2" /></svg>
);

export const BellIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 3h-15L6 16Z" /><path d="M10.3 21a2 2 0 0 0 3.4 0" /></svg>
);
