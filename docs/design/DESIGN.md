# OpenPulse Design System — Brand Contract

**Status:** Canonical. Every UI/UX session references this file. No visual value may be invented, approximated, or "improved" without updating this document first.

**North star:** the data density of a Bloomberg Terminal with the visual richness of the Metric Flow dark dashboard (`docs/design/metric-flow-reference.png`). Dark rich cards, smooth charts, professional and striking. Not gimmicky.

**What the Metric Flow reference establishes** (read the image before any UI work):
- A near-black canvas with cards one step lighter, softly rounded, separated by subtle 1px borders — depth comes from layered surface tones, never from box shadows.
- One warm accent color carries the entire interface: nav active state, heatmap intensity, chart emphasis, delta badges. For OpenPulse that accent is brand red `#C0392B`.
- KPI cards lead with a quiet label, a very large bold numeric value, a compact delta pill, and a small grey period line.
- Dense tables with uppercase tracked column headers, generous row height, and color-coded deltas with directional arrows.
- Smooth multi-series line charts with a dashed vertical crosshair and a floating dark tooltip card.
- A fixed left sidebar with quiet grey nav labels and a single visually distinct active item.

OpenPulse translates that language to South African political intelligence: sentiment replaces revenue, parties replace products, the accent is brand red.

---

## 1. Color Palette

Every color used anywhere in OpenPulse. No other hex values are permitted without amending this table.

### 1.1 Surfaces

| Role | Hex | Usage |
|---|---|---|
| App background | `#111111` | The page canvas everywhere — dashboard, matrix, agent, landing. Never pure black `#000000`. |
| Card background | `#1A1A1A` | All cards, panels, table containers, input bars. |
| Card border | `#2A2A2A` | 1px solid on every card. Also the row separator color and the empty track of volume bars. |
| Active nav background | `#1F1F1F` | Slightly lighter than card bg; only for the active navigation item. |
| Actionable-signal background | `#1A1500` | Dark amber wash behind the actionable-signal callout inside Intelligence Briefs. Used nowhere else. |

### 1.2 Text

| Role | Hex | Usage |
|---|---|---|
| Primary text | `#EEEEEE` | Headlines, body copy, card titles, active nav labels, brief paragraphs. |
| Data values | `#FFFFFF` | Numeric data only, always bold, always JetBrains Mono. White is reserved for numbers — it makes data pop above prose. |
| Metadata / labels | `#666666` | Uppercase labels, timestamps, source names, period labels, column headers, inactive nav, delta subscripts, neutral heatmap midpoint. |

### 1.3 Semantic / brand

| Role | Hex | Usage |
|---|---|---|
| Brand red | `#C0392B` | The signature. Doubles as strong-negative sentiment. Active nav border, CTAs, MORNING BRIEF button, ASK PULSE links, volume bar fill, EFF chart line. Never replaced, never tinted to a different red. |
| Positive | `#22C55E` | Positive sentiment scores, positive deltas, upward sparklines, ANC chart line, strong-positive heatmap end. |
| Negative | `#C0392B` | Same value as brand red — the brand *is* the negative end of the scale. Negative scores, negative deltas, downward accents. |
| Neutral / warning | `#F59E0B` | Amber. Neutral-leaning sentiment, pipeline live dot, actionable-signal border, new-signal flash, MK chart line. |
| DA blue (chart only) | `#3B82F6` | DA trajectory line only. Not a general-purpose color. |

### 1.4 Rules

- **No box shadows anywhere.** Depth comes from surface tone (`#111111` → `#1A1A1A` → `#1F1F1F`) and 1px `#2A2A2A` borders.
- **No card-within-card.** A card contains rows, charts, and text — never another bordered card.
- **No gradients** on surfaces. Heatmap intensity mapping is the only permitted color interpolation.
- **White (`#FFFFFF`) is data-only.** Prose is never brighter than `#EEEEEE`.
- **Brand red `#C0392B` appears on every screen** in at least one place (nav, CTA, score, or bar). It is the identity thread.

---

## 2. Typography

OpenPulse is a data product, not a marketing site. All sizing is dense.

| Role | Font | Size | Weight | Case / tracking | Color |
|---|---|---|---|---|---|
| Numeric data values | JetBrains Mono | context-dependent (KPI large ~28–32px, table/score 13px) | 700 (bold) | as-is | `#FFFFFF` or sentiment color |
| Column headers, nav labels, micro-labels | UI sans (system stack) | 10–11px | 500–600 | UPPERCASE, `letter-spacing: 0.08em` | `#666666` (active nav `#EEEEEE`) |
| Card titles | UI sans | 13–14px | 500 (medium) | sentence case | `#EEEEEE` |
| Page titles | Playfair Display (serif — existing, kept) | page-level, e.g. 24–32px | 500–600 | as-is | `#EEEEEE` |
| Body / intelligence text | UI sans | 14px | 400 | sentence case | `#EEEEEE`, `line-height: 1.45` (tight) |
| Metadata lines (source · timestamp · type) | UI sans | 10px | 400–500 | UPPERCASE where labelling | `#666666` |

Font stack definitions:

```css
--font-mono: 'JetBrains Mono', ui-monospace, 'SF Mono', monospace;
--font-serif: 'Playfair Display', Georgia, serif;
--font-sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
```

Rules:
- Every number that represents data (scores, counts, deltas, percentages, ticker values, "01 02 03" step numbers) is JetBrains Mono. No exceptions.
- Playfair Display is reserved for page titles and the landing hero. It never appears inside cards, tables, or the agent panel.
- Uppercase labels always carry tracking (`0.08em`). Untracked uppercase is a defect.
- No font sizes above the stated ranges inside dashboard cards — big type belongs to KPI values and page/hero titles only.

---

## 3. Token Reference

Canonical CSS custom property names. All prototypes and production CSS use these names.

```css
:root {
  /* Surfaces */
  --op-bg:              #111111;
  --op-card:            #1A1A1A;
  --op-border:          #2A2A2A;
  --op-nav-active-bg:   #1F1F1F;
  --op-amber-wash:      #1A1500;

  /* Text */
  --op-text:            #EEEEEE;
  --op-data:            #FFFFFF;
  --op-muted:           #666666;

  /* Semantic */
  --op-red:             #C0392B;   /* brand + negative */
  --op-green:           #22C55E;   /* positive */
  --op-amber:           #F59E0B;   /* neutral / live / warning */
  --op-blue:            #3B82F6;   /* DA chart line only */

  /* Shape */
  --op-radius:          12px;      /* cards */
  --op-radius-pill:     999px;     /* badges, chips */
  --op-border-w:        1px;
  --op-accent-border-w: 3px;       /* left borders: nav, signal rows, callouts */

  /* Spacing */
  --op-gap:             16px;      /* grid gap between cards */
  --op-card-pad:        16px;      /* card inner padding (20px allowed on large panels) */
  --op-row-pad-y:       10px;      /* signal/table row vertical padding */

  /* Layout */
  --op-sidebar-w:       200px;
  --op-agent-queries-w: 280px;
  --op-sparkline-w:     50px;
  --op-volume-h:        4px;
  --op-dot-size:        8px;

  /* Type */
  --op-font-mono: 'JetBrains Mono', ui-monospace, 'SF Mono', monospace;
  --op-font-serif: 'Playfair Display', Georgia, serif;
  --op-font-sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  --op-text-body:       14px;
  --op-text-title:      13px;      /* card titles 13–14px */
  --op-text-label:      10px;      /* micro labels 10–11px */
  --op-tracking:        0.08em;
  --op-leading-tight:   1.45;

  /* Motion */
  --op-ease-out:        cubic-bezier(0.16, 1, 0.3, 1);
  --op-dur-tooltip:     120ms;
  --op-dur-cell:        150ms;
  --op-dur-bar:         400ms;
  --op-dur-draw:        600ms;
  --op-dur-countup:     800ms;
  --op-dur-flash:       800ms;
  --op-dur-flip:        80ms;
  --op-dur-pulse:       2s;
  --op-stagger-col:     30ms;
}
```

---

## 4. Components

Ten canonical components. Purpose, structure, exact values, states, animation.

### 4.1 KPI Stat Card

**Purpose:** top-of-dashboard metric overview (articles today, active shifts, avg sentiment, pipeline volume).

**Structure:**
```html
<div class="kpi-card">
  <div class="kpi-label">ARTICLES TODAY</div>
  <div class="kpi-row">
    <span class="kpi-value">344</span>
    <svg class="kpi-sparkline">…</svg>
  </div>
  <div class="kpi-foot">
    <span class="kpi-delta up">▲ +12.5%</span>
    <span class="kpi-period">vs previous 24h</span>
  </div>
</div>
```

**CSS values:**
- Card: bg `var(--op-card)`, border `1px solid var(--op-border)`, radius `12px`, padding `16px`.
- Label: 10px, uppercase, tracked `0.08em`, `#666666`.
- Value: JetBrains Mono, bold, `#FFFFFF`, large (~28–32px).
- Sparkline: 50px wide inline SVG (see 4.10), baseline-aligned with the value.
- Delta badge: small pill (`border-radius: 999px`, padding `2px 8px`, 10–11px JetBrains Mono); positive = `#22C55E` text on a faint green wash, negative = `#C0392B` text on a faint red wash.
- Period label: 10px `#666666`.

**States:** default only. No hover elevation, no shadow.

**Animation:** odometer count-up on load — value animates 0 → final over 800ms ease-out via `requestAnimationFrame` (see §5).

### 4.2 Sentiment Heatmap Cell

**Purpose:** entity × time sentiment matrix (parties as rows, days/hours as columns) — the OpenPulse equivalent of Metric Flow's "Orders by time" grid.

**Colors:** intensity-mapped along a diverging scale:
`#C0392B` (strong negative, −1.0) → `#666666` (neutral, 0.0) → `#22C55E` (strong positive, +1.0).
Interpolate linearly in each half. Magnitude may additionally modulate opacity (weak values sit closer to the card background); the empty/no-data cell is `#1A1A1A` with a `1px #2A2A2A` border.

**Size:** equal-width cells, consistent height across the grid (square-ish, ~28–36px depending on column count), `border-radius: 6px` (half card radius — cells are sub-card elements), `2–3px` gap.

**Structure:** CSS grid; row labels (party abbreviations) left in 10px uppercase `#666666`; column labels (time) beneath in the same style.

**States:** hover shows the tooltip (see §5 tooltip spec) with entity, period, exact score, article count.

**Animation:** staggered fade-in on load — `opacity 0 → 1`, 150ms ease-out, 30ms delay per cell **column** (all cells in column *n* start at `n × 30ms`).

### 4.3 Party Sentiment Trajectory Chart

**Purpose:** 30-day multi-line sentiment trend for major parties.

**Line colors (fixed, non-negotiable):**

| Party | Hex |
|---|---|
| ANC | `#22C55E` |
| DA | `#3B82F6` |
| MK | `#F59E0B` |
| EFF | `#C0392B` |

**Style:** smooth curves (cubic bezier interpolation), **no area fill**, `2px` stroke, round line caps/joins. Gridlines: horizontal only, `1px #2A2A2A`. Axis labels: 10px uppercase `#666666`. Legend: 10px uppercase labels with 8px color swatch dots, top-right of the card.

**Hover:** dashed `1px #666666` vertical crosshair at the cursor's x-position with dot markers on each line; tooltip slides in (opacity + translateY, 120ms ease-out) showing the date, each party's exact score in JetBrains Mono, and the article count. Tooltip surface: `#1A1A1A`, `1px #2A2A2A` border, `8px` radius, `8px 12px` padding — matching the Metric Flow floating tooltip card.

**Animation:** left-to-right line draw on load — `stroke-dashoffset` from full path length to 0, 600ms ease-out, all lines simultaneously.

### 4.4 Signal / Article Row

**Purpose:** flat article feed inside cards (Signal Inbox, Latest Evidence).

**Layout per row:**
```html
<div class="signal-row" data-sentiment="negative">
  <div class="signal-meta">NEWS24 · 14:32 · SENTIMENT SHIFT</div>
  <div class="signal-main">
    <span class="signal-headline">Coalition talks stall as budget deadline looms</span>
    <span class="signal-score">-0.62</span>
    <a class="signal-ask">ASK PULSE →</a>
  </div>
</div>
```

- Top line: `[SOURCE · TIMESTAMP · SIGNAL TYPE]` — 10px, uppercase, `#666666`, `·` separators.
- Middle: headline — 13px, medium weight (500), `#EEEEEE`.
- Right: score — JetBrains Mono, right-aligned, color-coded (`#22C55E` / `#C0392B` / `#F59E0B`).
- Far right: `ASK PULSE →` — `#C0392B`, small caps/uppercase, 10px, tracked.

**CSS values:**
- Left border: `3px solid`, color = row sentiment (`#C0392B` negative / `#22C55E` positive / `#F59E0B` neutral).
- Separator between rows: `1px solid #2A2A2A` (border-bottom; last row none).
- Row padding: `10px 12px`; rows sit flat inside the card.
- **No box shadows. No card-within-card** — rows are flat, separated only by the 1px line.

**States:** hover — background lifts to `#1F1F1F`; left border and text colors unchanged. New arrival — flash animation (see §5).

### 4.5 Intelligence Brief Panel

**Purpose:** the Pulse agent response format.

**Structure:**
```html
<div class="brief">
  <div class="brief-header">
    <span class="brief-subject">ANC — GAUTENG COALITION RISK</span>
    <span class="brief-confidence" data-level="high">87%</span>
    <span class="brief-sources">
      <span class="chip">News24</span><span class="chip">EWN</span><span class="chip">Daily Maverick</span>
    </span>
  </div>
  <hr class="brief-divider" />
  <div class="brief-body">
    <p>…</p>
    <div class="brief-signal">
      <strong>ACTIONABLE SIGNAL:</strong> …
    </div>
  </div>
</div>
```

**CSS values:**
- Header row: subject in uppercase `#EEEEEE` (11–12px tracked); confidence badge is a pill, JetBrains Mono percentage, color-coded — ≥0.7 `#22C55E`, 0.4–0.69 `#F59E0B`, <0.4 `#C0392B` (confidence is always surfaced, never hidden — project non-negotiable); source chips are pills (`border-radius: 999px`, `2px 8px` padding, `1px #2A2A2A` border, 10px `#666666` text).
- Divider: `1px solid #2A2A2A`, full width.
- Body: paragraphs 14px `#EEEEEE`, `line-height: 1.45`, paragraph spacing `10px`.
- Actionable signal section: `3px solid #F59E0B` left border, background `#1A1500`, padding `10px 12px`, radius `6px` on the right corners, callout text bold.

**Animation:** typewriter streaming — response text appears progressively as tokens stream (character/word-chunk append). No cursor gimmicks beyond a simple block caret while streaming.

### 4.6 Navigation Item

**Purpose:** sidebar navigation (Dashboard, IEC Matrix, Pulse Agent, Signals, Settings).

| State | Text | Left border | Background |
|---|---|---|---|
| Default | uppercase 11px tracked `0.08em`, `#666666` | none (3px transparent reserved so text never shifts) | transparent |
| Active | `#EEEEEE` | `3px solid #C0392B` | `#1F1F1F` |
| Hover | `#EEEEEE` | no border change | transparent |

Item padding: `10px 16px`; icon (if present) 16px, inherits text color. Transition: `color 120ms ease-out, background 120ms ease-out`.

### 4.7 Pipeline Live Indicator

**Purpose:** signals the ingestion pipeline is running.

**Layout:** `[dot] PIPELINE LIVE — 344 articles today` — dot, then primary text (10–11px uppercase tracked `#EEEEEE`), then secondary label (10px `#666666`).

**Dot:** 8px circle, `#F59E0B` fill, no border.

**Animation:** infinite pulse — scale `1 → 1.4 → 1`, opacity `1 → 0.4 → 1`, 2s ease-in-out infinite (exact keyframes in §5).

### 4.8 Party Score Ticker

**Purpose:** live horizontal strip of top party scores (dashboard header / IEC Matrix top / landing).

**Layout:** `ANC 0.42 · DA -0.13 · EFF -0.58` — party abbreviation in 10px uppercase tracked `#666666`; score in JetBrains Mono bold, color-coded by sign (`#22C55E` / `#C0392B`, near-zero `#F59E0B`); items separated by `·` in `#666666` with `12px` horizontal gaps.

**Updates:** on score change, the number runs the 80ms flip animation (see §5) — `rotateX` flip with the value swapping mid-flip. On the landing page the strip may auto-scroll as a marquee loop; inside the app it is static and updates in place.

### 4.9 Volume Bar

**Purpose:** relative article volume inside table cells.

**Style:** track `height: 4px`, full cell width, background `#2A2A2A`, `border-radius: 2px`; fill `#C0392B`, same radius, width = value% of the row maximum.

**Animation:** on load, fill width animates `0 → value%`, 400ms ease-out.

**States:** none beyond load. The bar never gets labels inside it; the numeric count, if shown, sits beside it in JetBrains Mono.

### 4.10 Sparkline

**Purpose:** 50px inline trend in table cells and KPI cards.

**Style:** inline SVG, `width: 50px`, height ~16–20px, single polyline/path, `1px` stroke, no fill, no axes, no labels, no dots — pure trend signal. Stroke color matches sentiment direction of the trend: rising `#22C55E`, falling `#C0392B`, flat `#666666`.

**States/animation:** none. Sparklines render instantly (they are too small for a draw animation to read as anything but lag).

---

## 5. Animation System

Exact values. Anything animated in OpenPulse uses one of these; do not invent new timings.

| Animation | Property | Values | Duration / easing |
|---|---|---|---|
| Pipeline dot | transform, opacity | scale 1→1.4→1, opacity 1→0.4→1 | 2s infinite ease-in-out |
| KPI count-up | textContent (JS) | 0 → value | 800ms ease-out, requestAnimationFrame |
| Heatmap cells | opacity | 0 → 1 | 150ms ease-out, +30ms stagger per column |
| Line chart draw | stroke-dashoffset | pathLength → 0 | 600ms ease-out |
| Volume bars | width | 0 → value% | 400ms ease-out |
| New signal flash | border-left-color | amber `#F59E0B`, then fade to sentiment color | 800ms total |
| Score flip | transform | rotateX 0→90deg, swap value, 90→0deg | 80ms total |
| Tooltip | opacity, transform | 0→1, translateY(4px)→0 | 120ms ease-out |

Reference CSS:

```css
@keyframes op-pulse {
  0%, 100% { transform: scale(1);   opacity: 1; }
  50%      { transform: scale(1.4); opacity: 0.4; }
}
.pipeline-dot { animation: op-pulse 2s ease-in-out infinite; }

@keyframes op-cell-in {
  from { opacity: 0; } to { opacity: 1; }
}
.heatmap-cell {
  animation: op-cell-in 150ms ease-out both;
  /* JS sets: animation-delay: calc(var(--col) * 30ms); */
}

.chart-line {
  stroke-dasharray: var(--path-length);
  stroke-dashoffset: var(--path-length);
  animation: op-draw 600ms ease-out forwards;
}
@keyframes op-draw { to { stroke-dashoffset: 0; } }

.volume-fill { width: 0; transition: width 400ms ease-out; }
/* JS sets final width on mount */

@keyframes op-flash {
  0%   { border-left-color: #F59E0B; }
  100% { border-left-color: var(--sentiment-color); }
}
.signal-row.is-new { animation: op-flash 800ms ease-out both; }

.score-flip { transition: transform 80ms ease-in-out; }
/* JS: rotateX(90deg) → swap text → rotateX(0) */

.tooltip {
  opacity: 0; transform: translateY(4px);
  transition: opacity 120ms ease-out, transform 120ms ease-out;
}
.tooltip.is-visible { opacity: 1; transform: translateY(0); }
```

KPI count-up (JS pattern, requestAnimationFrame):

```js
function countUp(el, value, duration = 800) {
  const start = performance.now();
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  function frame(now) {
    const t = Math.min((now - start) / duration, 1);
    el.textContent = format(value * easeOut(t));
    if (t < 1) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
```

Rules:
- Load animations run **once** per mount, never on data refresh (except score flip and signal flash, which are the refresh animations).
- Respect `prefers-reduced-motion: reduce` — disable all of the above except instant state changes.
- Nothing bounces, springs, or overshoots. Ease-out only (plus the ease-in-out pulse).

---

## 6. Page Layouts

Global rules: canvas `#111111`; grid gap `16px` between cards; card padding `16px` (20px on large panels); fixed left sidebar `200px` wide, background `#111111`, `1px #2A2A2A` right border, on all app pages (not landing).

### 6.1 Dashboard

```
┌─────────┬──────────────────────────────────────────────┐
│         │  [KPI] [KPI] [KPI] [KPI]        4 cols, 16px │
│ SIDEBAR ├───────────────────────┬──────────────────────┤
│  200px  │  SENTIMENT HEATMAP    │  PARTY TRAJECTORY    │
│ #111111 │  55%                  │  45%                 │
│         ├───────────────────────┼──────────────────────┤
│         │  SIGNAL INBOX 50%     │  LATEST EVIDENCE 50% │
└─────────┴───────────────────────┴──────────────────────┘
```

- Top: 4-column KPI bar, equal widths, 16px gap.
- Middle: heatmap card 55% width left, trajectory chart card 45% right.
- Bottom: Signal Inbox feed 50% / Latest Evidence feed 50%, both built from Signal Rows (§4.4).
- Sidebar: fixed left, 200px, `#111111`.

### 6.2 IEC / Party Matrix

- Top: live ticker strip (§4.8) of the top 3 party scores.
- Below: one full-width table card. Columns:

| Column | Content |
|---|---|
| Party | name + abbreviation, 13px `#EEEEEE` |
| Score | JetBrains Mono bold, color-coded by sentiment |
| 7D Trend | 50px sparkline (§4.10) |
| Volume | animated volume bar (§4.9) |
| Delta | grey subscript vs previous week — 10px `#666666`, signed value in JetBrains Mono |

- Column headers: 10px uppercase tracked `#666666`; row separators `1px #2A2A2A`; no zebra striping.

### 6.3 Pulse Agent

```
┌─────────┬────────────────┬────────────────────────────┐
│ SIDEBAR │ [MORNING BRIEF]│                            │
│  200px  │ Suggested      │   INTELLIGENCE BRIEF       │
│         │ Queries        │   (§4.5)                   │
│         │ 280px          │   remaining width          │
│         ├────────────────┴────────────────────────────┤
│         │  [ input bar………………………………………  ] [SEND]       │
└─────────┴─────────────────────────────────────────────┘
```

- Left panel: 280px — Suggested Queries list (each query styled like a quiet nav item: 13px `#EEEEEE` on hover, `#666666` default).
- MORNING BRIEF button: prominent, `#C0392B` background, white uppercase tracked label, positioned **above** the query list.
- Right panel: remaining width — Intelligence Brief panel (§4.5) with typewriter streaming.
- Bottom: full-width input bar (`#1A1A1A`, `1px #2A2A2A` border, 12px radius) + SEND button (`#C0392B`).

### 6.4 Landing Page

- Background `#111111`, no sidebar.
- Hero: Playfair Display serif headline, centered.
- Ticker strip below hero: horizontal scroll loop — `PIPELINE LIVE · 344 ARTICLES TODAY · 12 ACTIVE SHIFTS` — 10–11px uppercase tracked, live dot (§4.7) leading.
- Stats strip: JetBrains Mono numbers that count up (§5 KPI count-up) **on scroll into view** (IntersectionObserver-triggered, once).
- HOW IT WORKS: 3 dark cards (`#1A1A1A`, 12px radius, `1px #2A2A2A`), numbered `01 02 03` in JetBrains Mono `#C0392B`.
- CTA: `REQUEST ACCESS` — `#C0392B` background, white uppercase tracked label, **no border-radius** (sharp corners are the CTA's signature; the only intentionally unrounded element), red glow pulse on hover:

```css
.cta:hover {
  animation: op-cta-glow 1.6s ease-in-out infinite;
}
@keyframes op-cta-glow {
  0%, 100% { box-shadow: 0 0 0 0 rgba(192, 57, 43, 0.5); }
  50%      { box-shadow: 0 0 24px 4px rgba(192, 57, 43, 0.35); }
}
```

(This hover glow is the sole sanctioned use of `box-shadow` in the entire system, and only on the landing CTA.)

---

## 7. Usage Rules

**Allowed / required**
- Only the hex values in §1. Only the timings in §5. Only the token names in §3.
- JetBrains Mono for every data number; confidence always visible; brand red present on every screen.
- Flat rows separated by 1px lines inside cards; 3px left borders as the accent mechanism (nav, signal rows, callouts).
- Dense layouts: 16px gaps, 14px body, 10–11px labels.

**Forbidden**
- Box shadows (single exception: landing CTA hover glow).
- Card-within-card nesting; surface gradients; pure black backgrounds; white prose text.
- New colors, new font families, new animation timings, or rounded corners on the landing CTA.
- Party-specific styling logic in code — chart colors are a data-driven lookup keyed by entity, per the entity-agnostic rule.
- Light theme. OpenPulse is dark-only by design.
- Decorative animation. Every animation in §5 communicates data state (loading, updating, live); nothing animates for flourish.

**Amendment process:** change this file first, in its own commit, then implement. A prototype that deviates from DESIGN.md is wrong even if it looks good.
