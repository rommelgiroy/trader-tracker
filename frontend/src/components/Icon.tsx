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

export const BookIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M5 3v18M19 3v18" /><path d="M5 7h6M5 11h4M5 15h7M19 8h-5M19 12h-7M19 16h-4" /></svg>
);

export const HeatIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}>
    <rect x="3.5" y="3.5" width="5" height="5" />
    <rect x="9.5" y="3.5" width="5" height="5" fill="currentColor" stroke="none" opacity="0.45" />
    <rect x="15.5" y="3.5" width="5" height="5" />
    <rect x="3.5" y="9.5" width="5" height="5" fill="currentColor" stroke="none" opacity="0.75" />
    <rect x="9.5" y="9.5" width="5" height="5" fill="currentColor" stroke="none" />
    <rect x="15.5" y="9.5" width="5" height="5" fill="currentColor" stroke="none" opacity="0.3" />
    <rect x="3.5" y="15.5" width="5" height="5" />
    <rect x="9.5" y="15.5" width="5" height="5" fill="currentColor" stroke="none" opacity="0.55" />
    <rect x="15.5" y="15.5" width="5" height="5" />
  </svg>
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

export const TerminalIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9.5l3 2.5-3 2.5M12.5 15H17" /></svg>
);

export const BellIcon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 3h-15L6 16Z" /><path d="M10.3 21a2 2 0 0 0 3.4 0" /></svg>
);
