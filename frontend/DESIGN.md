# Trader Tracker — Design System

Refined dark terminal for a solo trader checking perp positioning hourly.
Flat surfaces, hairline borders do the structure work. No gradients, no glow,
no glass, no emoji. Density is a feature; whitespace is spent on hierarchy.

## Tokens (`src/styles/tokens.css` is source of truth)

### Color
| Token | Value | Use |
|---|---|---|
| `--bg-0` | `#0B0D10` | app background |
| `--bg-1` | `#101318` | panels |
| `--bg-2` | `#161B22` | raised rows / hover |
| `--bg-3` | `#1D242F` | active nav, inputs focus |
| `--line` | `#222A35` | hairline borders |
| `--line-strong` | `#2E3947` | emphasis borders |
| `--text-1` | `#E6EDF3` | primary text / numbers |
| `--text-2` | `#9AA7B4` | secondary text |
| `--text-3` | `#5F6B7A` | labels, captions |
| `--accent` | `#6EA8FE` | interactive, focus, links |
| `--up` | `#3FB68B` | longs, positive |
| `--down` | `#E5534B` | shorts, negative, stop |
| `--warn` | `#D29922` | funding extremes, caution |
| `--pool-buy` | `#E8944A` | buy-side liquidity pools |
| `--pool-sell` | `#5EA8FF` | sell-side liquidity pools |

Semantic color is never decorative: green/red always mean direction/P&L polarity.

### Typography
- UI: **IBM Plex Sans** (400/500/600) — technical, not Inter-default.
- Data: **IBM Plex Mono** (400/500) for every number, price, timestamp.
- Scale: 11px uppercase labels (0.08em tracking) / 12px small / 13px base UI /
  15px panel titles / 20px view titles / 26px hero numbers. Line-height 1.25 headings, 1.5 body.
- Numerals: tabular (`font-variant-numeric: tabular-nums`) in prose; mono in tables.

### Spacing, radii, elevation
- 4px base scale: `--s1:4 --s2:8 --s3:12 --s4:16 --s5:20 --s6:24 --s8:32`
- Radii: 4px chips/inputs, 6px buttons, 8px panels. No pill-everything.
- Elevation: borders only. One shadow token for menus/popovers: `0 8px 24px rgba(0,0,0,.45)`.
- Motion: 120ms ease-out color/bg transitions; `prefers-reduced-motion` disables.

### Components
- **Panel**: bg-1, 1px `--line`, radius 8, header row with 11px uppercase label.
- **Buttons**: flat bg-2, border line-strong; primary = accent text/border (not filled purple);
  focus-visible 2px accent outline offset 2px. Loading state disables + label changes.
- **Tables**: 13px mono numerals right-aligned, 12px left-aligned labels, row hover bg-2,
  sticky header bg-1, scores as flat bars (no glow).
- **Chips**: 4px radius, bordered, text-2; direction chips tinted up/down at 12% alpha.
- **States**: skeleton blocks (bg-2 pulse), empty states explain *why* + next action,
  errors are inline banners with Retry. Nothing spins forever.

### Layout
- Left rail 216px (wordmark, nav with stroke icons, system status at foot).
- Content fluid, padding 20–24px. Breakpoint ≤920px: rail becomes top bar with horizontal nav;
  panels stack; tables scroll horizontally. Desktop-first by design.

### Icons
Inline SVG stroke icons (16px, 1.5 stroke, round caps), authored as components in
`src/components/Icon.tsx`. No emoji anywhere in chrome.
