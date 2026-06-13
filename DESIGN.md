# Design

## Theme
Oscilloscope instrument. Near-black surfaces, faint phosphor-tinted graticule,
monospace data readouts, hairline rules. A single phosphor-green signal color
carries the live ink trail, active controls, and meter fills. Low stimulation by
construction: chrome recedes, the stroke and the numbers are the only luminous
elements.

## Color (OKLCH)
Shared tokens, identical across `client.html` and `dashboard.html`.

| Role | Token | Value | Use |
|---|---|---|---|
| Page base | `--bg` | `oklch(0.155 0.006 160)` | app background |
| Deep base | `--bg-deep` | `oklch(0.12 0.006 160)` | vignette, wells |
| Surface | `--surface` | `oklch(0.205 0.008 162)` | panels, HUD |
| Raised | `--surface-2` | `oklch(0.245 0.010 162)` | inputs, segmented controls |
| Hairline | `--line` | `oklch(0.42 0.03 155 / .30)` | borders, graticule major |
| Hairline soft | `--line-soft` | `oklch(0.42 0.03 155 / .14)` | graticule minor |
| Ink | `--ink` | `oklch(0.94 0.012 155)` | primary text, data values |
| Ink dim | `--ink-dim` | `oklch(0.74 0.012 158)` | labels |
| Ink mute | `--ink-mute` | `oklch(0.60 0.012 160)` | secondary/units (AA on bg) |
| **Signal** | `--signal` | `oklch(0.86 0.205 152)` | live ink, active state, meters |
| Signal dim | `--signal-dim` | `oklch(0.72 0.16 152)` | secondary signal, hover |
| Signal deep | `--signal-deep` | `oklch(0.52 0.12 152)` | meter tracks, glow base |
| Warning | `--warn` | `oklch(0.80 0.15 85)` | drop rate, degraded latency |
| Danger | `--danger` | `oklch(0.66 0.18 25)` | quit, error logs |

`color-scheme: dark`. The signal green is the only saturated color; warn/danger
appear only on the value they describe, never as decoration.

## Typography
System stacks only (no webfonts: offline LAN, zero build, instant load).
- **Mono** `--mono`: `ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace`. Carries all data: readouts, labels, values, logs.
- **Sans** `--sans`: `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`. Titles and prose only.
- Fixed rem scale (product, not fluid): 11px labels / 12–13px body / 15px values / 18–22px titles. Weight + the mono/sans split carry hierarchy, not size jumps.
- Uppercase tracked labels are allowed here as instrument nomenclature (≤2 words, mono), not as section eyebrows.

## Shape
Strictly rectilinear: every corner is square (`--r: 0`, `--r-sm: 0`; no pills, no
rounded controls, no rounded slider thumbs). No decorative round dots anywhere,
section headers carry no bullet marker, and state indicators are small filled
**squares**, not circles. The look is sharp instrument panel, not soft app card.

## Motion
State-reporting only, 120–220ms, ease-out. The phosphor trail decays via canvas
`destination-out` (a material, not a CSS animation). The square connection
indicator pulses only while connecting; the loader is a rotating square. Reduced-
motion: trail persists without decay shimmer, indicator goes static, panels
cross-fade instead of slide.

## Components
- **HUD readout**: mono label + value + unit, hairline-separated. The core unit.
- **Segmented control**: 2 options, square raised track, signal fill on active.
- **Meter**: thin square track (`--signal-deep`) + signal fill, optional numeric tail.
- **Sparkline**: tiny canvas, signal stroke on transparent, for rate/latency history.
- **Drawer/sheet** (iPad): edge-docked settings, thumb-reachable tab handle.
- **Status indicator**: a small square + state word; color = `--ink-mute` (idle) →
  `--warn` (connecting) → `--signal` (streaming) → `--danger` (failed).

## Layout
- **client.html**: full-viewport capture canvas = the ink preview. Graticule
  behind, persistent-trail canvas + cursor/reticle canvas above, HUD top-left,
  live meters bottom-left, settings drawer docked right with a thumb tab.
- **dashboard.html**: single fluid column that becomes two at ≥640px. Sized for
  a ~520×760 Electrobun window first; scales up in a browser. Sections:
  connect (QR + URL), link state, live telemetry (meters + sparklines), mapping
  controls, danger actions, log console.
