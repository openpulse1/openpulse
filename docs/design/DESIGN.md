# OpenPulse Design System — Brand Contract v2

**Status:** Canonical. Every UI decision in OpenPulse defers to this document.
**Supersedes:** DESIGN.md v1 (Metric Flow derivative — retired for producing dashboard anti-patterns).
**Reference image:** `docs/design/metric-flow-reference.png` informs *density and dark surfaces only*. It does not inform badges, pills, gradients, or card nesting.

---

## 1. Core Philosophy

**The design must disappear. The intelligence must dominate.**

OpenPulse is an intelligence terminal, not a SaaS dashboard. The references are
Bloomberg Terminal, Reuters Eikon, Palantir Gotham, the Financial Times, Linear,
and GitHub Issues. The anti-references are startup SaaS dashboards, Tailwind UI
kits, and AI-generated component libraries.

The difference in one sentence: **Bloomberg shows you numbers. A SaaS dashboard
shows you that it is a dashboard.** OpenPulse must be Bloomberg.

Practical consequences:

1. **Information over decoration.** If an element does not carry information,
   it does not exist. Ornamental borders, glows, gradients, and badges are
   deleted, not styled.
2. **Typography does the work.** Hierarchy is expressed through size, weight,
   case, and opacity — not through boxes, backgrounds, or color fills.
3. **Color is a signal, never a skin.** When color appears, it means something
   changed, something is positive/negative, or something needs action.
4. **Density is respect.** An analyst scans hundreds of data points per minute.
   Whitespace is used deliberately for grouping, never to pad a screen into
   looking "designed".

---

## 2. The 90/10 Accent Rule

The brand accent `#C0392B` may never exceed **10% of visible screen surface**.

The accent appears in exactly three situations:

| Sanctioned use | Example |
|---|---|
| Active nav left border | 2px bar on the active sidebar item |
| Primary CTAs | REQUEST ACCESS, MORNING BRIEF, SEND |
| Genuine critical alerts | A breaking-signal row's 2px status bar |

**Enforcement:** if a screenshot of any page is dominated by red, the page is
wrong. Reviewers should squint at a page: it must read as near-monochrome with
occasional colored data points. The accent must never be used for headings,
icons, decorative dividers, hover backgrounds, or entity identification.

---

## 3. Dual Theme System

The app ships **dark (default)** and **light** themes, toggled via a
`data-theme` attribute on the `<html>` element and persisted in
`localStorage` under the key `op-theme`.

The only thing that changes between themes is **surface and text colors**.
Layout, density, typography, spacing, semantic colors, and forbidden patterns
are identical in both.

### 3.1 Token reference — dark theme (`:root`)

| Token | Value | Role |
|---|---|---|
| `--op-bg` | `#111111` | Page background |
| `--op-surface` | `#1A1A1A` | Raised surface (tooltips, the rare container) |
| `--op-surface-alt` | `#161616` | Alternate rows, strips, active nav bg |
| `--op-border` | `#1F1F1F` | All 1px rules and separators |
| `--op-text-primary` | `#EEEEEE` | Body text, headlines |
| `--op-text-data` | `#FFFFFF` | Data values (always JetBrains Mono) |
| `--op-text-meta` | `#4A4A4A` | Metadata — timestamps, counts, nearly invisible |
| `--op-text-label` | `#666666` | Section labels, secondary text |

### 3.2 Token reference — light theme (`[data-theme="light"]`)

| Token | Value | Role |
|---|---|---|
| `--op-bg` | `#F7F7F5` | Warm off-white page background |
| `--op-surface` | `#FFFFFF` | Raised surface |
| `--op-surface-alt` | `#F0F0EE` | Alternate rows, strips |
| `--op-border` | `#E0E0DC` | All 1px rules |
| `--op-text-primary` | `#1A1A1A` | Body text |
| `--op-text-data` | `#000000` | Data values |
| `--op-text-meta` | `#999999` | Metadata |
| `--op-text-label` | `#555555` | Section labels |

The light theme must feel like the Financial Times, Reuters, or Palantir's
light mode: warm off-white paper, near-black ink, identical information
density. It is **not** a white dashboard with colorful elements.

### 3.3 Semantic colors — identical in both themes

| Token | Value | Role |
|---|---|---|
| `--op-brand` | `#C0392B` | Accent (see 90/10 rule) |
| `--op-positive` | `#16A34A` | Positive sentiment / healthy |
| `--op-negative` | `#C0392B` | Negative sentiment / failing |
| `--op-neutral` | `#D97706` | Contested / warning / pipeline pulse |

### 3.4 Shape, spacing, motion tokens — identical in both themes

| Token | Value |
|---|---|
| `--op-radius-none` | `0px` — rows, tables, inputs, buttons |
| `--op-radius-sm` | `4px` — maximum, containers only |
| `--op-font-data` | `'JetBrains Mono', monospace` |
| `--op-font-body` | `system-ui, -apple-system, sans-serif` |
| `--op-font-display` | `'Playfair Display', serif` |
| `--op-gap-sm` | `8px` |
| `--op-gap-md` | `16px` |
| `--op-gap-lg` | `24px` |
| `--op-gap-xl` | `48px` |
| `--op-motion-fast` | `80ms` |
| `--op-motion-base` | `100ms` |

### 3.5 Data-visualization colors (`:root`, both themes)

| Token | Value | Role |
|---|---|---|
| `--op-party-anc` | `#22C55E` | ANC chart line |
| `--op-party-da` | `#3B82F6` | DA chart line |
| `--op-party-mk` | `#F59E0B` | MK Party chart line |
| `--op-party-eff` | `#C0392B` | EFF chart line |
| `--op-heat-strong-pos` | `#16A34A` | Heatmap cell, score > 0.5 |
| `--op-heat-mild-pos` | `#14532D` | Heatmap cell, 0.1 – 0.5 |
| `--op-heat-mild-neg` | `#450A0A` | Heatmap cell, −0.5 – −0.1 |
| `--op-heat-strong-neg` | `#C0392B` | Heatmap cell, < −0.5 |
| `--op-signal-bg` | `#111500` dark / `#FEFCE8` light | ACTIONABLE SIGNAL wash |
| `--op-glow` | `0 0 16px rgba(192,57,43,0.4)` | Landing CTA hover only |

Neutral heatmap cells (−0.1 to 0.1) use `--op-surface-alt`.
**No hardcoded hex is permitted outside the `:root` / `[data-theme="light"]`
token blocks.** Every component style references a token.

### 3.6 Theme toggle button

- Position: top-right of every page's nav/header region.
- Dark mode shows `☀ LIGHT`; light mode shows `☾ DARK`.
- Uppercase, 9px, tracked, `var(--op-text-label)`, plain text button, no
  background, no border. Hover: `var(--op-text-primary)`.

```html
<button class="theme-toggle" id="themeToggle">☀ LIGHT</button>
```

---

## 4. Typography Scale

| Level | Size / weight | Family | Color | Use |
|---|---|---|---|---|
| Display | 28–56px / 600 | Playfair Display | `--op-text-primary` | Page titles, landing hero |
| Data XL | 32–40px / 700 | JetBrains Mono | `--op-text-data` | KPI values, landing stats |
| Data | 11–13px / 400–700 | JetBrains Mono | `--op-text-data` or semantic | Scores, counts, timestamps |
| Body | 13px / 400–500 | system-ui | `--op-text-primary` | Headlines, brief paragraphs |
| Secondary | 12px / 400 | system-ui | `--op-text-label` | Descriptions |
| Label | 9–11px / 500, uppercase, `letter-spacing: 0.06–0.12em` | system-ui | `--op-text-label` | Section titles, nav |
| Metadata | 8–10px / 400 | system-ui or mono | `--op-text-meta` | Source lines, ages, counts |

**The four-level hierarchy rule.** Every screen has exactly four levels:
PRIMARY (large, opaque) → SECONDARY (medium, readable) → TERTIARY (small,
supporting) → METADATA (tiny, nearly invisible). No element may claim equal
visual weight with everything else. If two adjacent elements compete, demote
one.

Numbers are **always** JetBrains Mono. Prose is always the system stack.
Playfair Display is reserved for page identity (titles, wordmark, hero).

---

## 5. Forbidden Patterns — Zero Exceptions

These patterns signal AI-generated UI and must not appear anywhere:

1. **NO colored background pills or badges for entity or party names.**
   "ANC, DA, IFP" is plain comma-separated text. Never three badges.
2. **NO left border on every row by default.** A 2px left status bar appears
   ONLY when status is the primary information of that row. Never decorative.
   Never universal.
3. **NO nested cards.** One container level maximum.
4. **NO large border-radius on data components.** Maximum 4px on containers.
   0px on rows, tables, inputs. Never 8px or 12px on data components.
5. **NO gradients anywhere in the application.**
6. **NO box-shadows on data components.** Exception: landing page primary CTA
   hover glow ONLY.
7. **NO accent color (#C0392B) exceeding 10% of screen surface.** It appears
   for: active nav left border, primary CTAs, genuine critical alerts.
   Nothing else.
8. **NO colored background badges for status.** Status = 6px colored dot +
   plain text. No filled backgrounds.
9. **NO animations that delay reading.** Sanctioned: pipeline dot pulse (2s),
   row hover (80ms), landing count-up (rAF on scroll), tooltip appear (100ms).
   Forbidden: staggered cell animations, chart draw animations, score flip
   animations, entrance animations on any element.
10. **NO equal visual weight on all elements.** Every screen has exactly 4
    levels: PRIMARY (large, opaque) → SECONDARY (medium, readable) →
    TERTIARY (small, supporting) → METADATA (tiny, nearly invisible).
11. **NO borders solving layout problems.** Whitespace does that.
12. **NO source references as chips or pills.** Format:
    "eNCA · News24 · Daily Maverick" — plain text, middle dot separator,
    10px, metadata color.
13. **NO multiple colored elements competing per row.** One row communicates
    one thing at the highest level.

---

## 6. Component Patterns

### 6.1 KPI metric (no card)

Metrics sit directly on `--op-bg`, separated by 1px vertical border lines.
No backgrounds, no borders on the metric itself.

```html
<div class="kpi">
  <div class="kpi-value">91,169</div>          <!-- mono bold 32px, --op-text-data -->
  <div class="kpi-label">ARTICLES INDEXED</div> <!-- uppercase 10px, --op-text-label -->
  <div class="kpi-delta pos">+344 today ↑</div> <!-- 11px, semantic color -->
</div>
```

### 6.2 Signal / feed row

```html
<div class="signal-row">                <!-- min-height 50px, 1px border-bottom -->
  <div class="signal-body">
    <div class="signal-meta">eNCA · 09:41 · NEWS</div>   <!-- 10px, --op-text-meta -->
    <div class="signal-headline">Headline text…</div>     <!-- 13px, 500, --op-text-primary -->
  </div>
  <div class="signal-side">
    <span class="score neg">-0.42</span>                  <!-- mono 11px, colored number only -->
    <a class="ask-pulse" href="#">ASK PULSE →</a>         <!-- 10px, --op-brand -->
  </div>
</div>
```

A `2px` left status bar (`.critical`) is added **only** when `|sentiment| > 0.6`
or the row is genuinely BREAKING. Most rows have none.

### 6.3 Sentiment score

The number is colored; nothing else is. No background, no pill.
Positive → `--op-positive`, negative → `--op-negative`, |score| ≤ 0.1 →
`--op-text-label`. Always JetBrains Mono, always signed: `+0.34`, `-0.42`.

### 6.4 Status indicator

6px colored dot + plain text. Never a filled badge.

```html
<span class="status"><span class="dot healthy"></span>Healthy</span>
```

### 6.5 Heatmap cell

26px tall, no border, no radius, no animation. Bucketed into the five
`--op-heat-*` levels (§3.5). Hover shows the shared tooltip only.

### 6.6 Tooltip

`--op-surface`, `--op-radius-sm`, 1px `--op-border`, 10px padding, appears in
100ms (opacity only). Content: `Entity · Date · Score: X.XX`.

### 6.7 Data table row

Row height 40–44px, no outer border, alternating `--op-bg` /
`--op-surface-alt` backgrounds where density demands it. Hover:
`--op-surface` full row in 80ms. Column headers: uppercase 10px
`--op-text-label` with a single 1px rule below.

### 6.8 Sparkline / trajectory line

Hand-drawn inline SVG. 1–1.5px stroke, no fill, no dot markers, no draw
animation. Line color matches sentiment direction (sparklines) or the fixed
party color (trajectory chart).

### 6.9 Nav item

Uppercase 11px, `letter-spacing: 0.06em`, `--op-text-label`, 12px 20px
padding. Active: `--op-text-primary` + 2px left `--op-brand` border +
`--op-surface-alt` background. Hover: text color change only, no background.

### 6.10 Intelligence brief container

The **only** sanctioned container in the app: `--op-surface`, 4px radius, 1px
`--op-border`, 16px padding. Header (subject + confidence + plain-text source
list), 1px separator, body paragraphs, optional ACTIONABLE SIGNAL block
(2px left `--op-neutral` border + `--op-signal-bg` wash).

---

## 7. Animation System

| Animation | Spec | Where |
|---|---|---|
| Pipeline dot pulse | opacity 1 → 0.35 → 1, 2s ease-in-out infinite | Sidebar / headers |
| Row hover | background/color, 80ms | All interactive rows |
| Tooltip appear | opacity 0 → 1, 100ms | Heatmap, chart |
| Landing count-up | rAF, 1200ms, ease-out cubic, IntersectionObserver-triggered | Landing stats only |
| Volume bar fill | width 0 → value, 400ms once on load | IEC table only |
| Streaming brief | 18ms/char typewriter + blinking block cursor | Agent page only |
| Landing marquee | translateX(−50%), 60s linear infinite, duplicated content | Landing ticker only |
| CTA hover glow | `box-shadow: var(--op-glow)` | Landing primary CTA only |

```css
@keyframes op-pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
@keyframes op-marquee { to { transform: translateX(-50%); } }
```

Everything else is static. All animation is disabled under
`prefers-reduced-motion: reduce`.

---

## 8. Page Layouts

All app pages: fixed 200px sidebar + fluid main column. Sections are separated
by 1px `--op-border` rules, **not** by cards.

### 8.1 Sidebar (identical on all app pages)

200px fixed left, `--op-bg`, 1px right border. Top: OPENPULSE (Playfair 18px)
+ INTELLIGENCE TERMINAL (uppercase 9px tracked). Nav: INTELLIGENCE, SIGNALS,
ENTITIES, NARRATIVES, SOCIAL, SOURCES, IEC / LGE 2026, AGENT. Bottom:
PIPELINE LIVE — 8px `--op-neutral` pulsing dot + uppercase 9px label +
SA POLITICAL INTELLIGENCE uppercase 8px `--op-text-meta`.

### 8.2 Dashboard (INTELLIGENCE)

KPI strip (4 metrics, vertical 1px separators) → heatmap 55% | trajectory
chart 45% → signal inbox 50% | latest evidence 50%. No top-level containers.

### 8.3 IEC / LGE 2026

Plain-text page header → 36px live-score ticker strip (`--op-surface-alt`) →
14-party table (44px rows, alternating backgrounds) → provincial dominance
table (9 rows).

### 8.4 Agent

Sidebar + 260px query panel (8 plain query rows + MORNING BRIEF brand button
at bottom) + response panel (scrollable briefs, input bar pinned to bottom).

### 8.5 Landing (public)

Fixed 56px nav → 100vh centered hero → 36px marquee ticker → stats strip
(count-up) → HOW IT WORKS on `--op-surface-alt` (3 containers, 4px radius
allowed) → request access → footer.

### 8.6 Narratives

Plain-text header → velocity strip (5 items, 1px vertical separators) →
active shifts table 62% | narrative timeline 38% → full-width party
narrative exposure matrix. Matrix glyphs are 13px JetBrains Mono block
characters — ██ high, █░ medium, ░░ low (50% opacity), — none — colored
by framing valence: `--op-positive`, `--op-negative`, or `--op-neutral`.

### 8.7 Social

Plain-text header → tier strip (3 columns) → account list 28% | post feed
44% | discourse summary + trending tags 28%. Twitter/X curated accounts only
— Bluesky is deprecated.

### 8.8 Sources

Plain-text header → pipeline health strip (3 metrics) → RSS feeds table
(37 rows) → YouTube channels table (29 rows) → circuit breakers list.

---

## 9. Light Theme Guidance

- `--op-bg` (`#F7F7F5`) is the paper. Almost everything sits directly on it.
- `--op-surface` (`#FFFFFF`) appears only where dark uses `#1A1A1A`: tooltips,
  the brief container, row hover, the landing HOW IT WORKS cards.
- `--op-surface-alt` (`#F0F0EE`) carries strips, alternating rows, and the
  active nav background.
- Text flips to near-black ink; data values are pure `#000000`.
- Semantic and data-viz colors do not change. `#14532D` and `#450A0A` heatmap
  mid-tones remain legible on the light paper because they are dark fills.
- If a light-mode screen looks like a colorful SaaS dashboard, it violates
  the contract — it must look like a broadsheet's markets page.

---

## 10. Correct vs Forbidden — Examples

**Entity references**

```html
<!-- CORRECT -->
<div class="parties">Parties: ANC, DA, IFP</div>

<!-- FORBIDDEN -->
<span class="pill anc">ANC</span><span class="pill da">DA</span>
```

**Status**

```html
<!-- CORRECT -->
<span><span class="dot" style="background:var(--op-positive)"></span> Healthy</span>

<!-- FORBIDDEN -->
<span class="badge badge-green">HEALTHY</span>
```

**Sources**

```html
<!-- CORRECT -->
<div class="sources">eNCA · News24 · Daily Maverick</div>

<!-- FORBIDDEN -->
<span class="chip">eNCA</span><span class="chip">News24</span>
```

**Containers**

```html
<!-- CORRECT: rows separated by 1px rules, no wrapper card -->
<section>
  <h3 class="section-label">SIGNAL INBOX</h3>
  <div class="signal-row">…</div>
</section>

<!-- FORBIDDEN: card inside card -->
<div class="card"><div class="card">…</div></div>
```

---

## 11. Amendment Process

1. Any new component or deviation is proposed as a PR editing **this file
   first**, with a rendered screenshot in both themes.
2. The proposal must state which existing rule it touches and why the change
   serves information over decoration.
3. The forbidden-patterns list (§5) may gain entries but entries may never be
   removed without a corresponding v3 of this contract.
4. Prototypes in `docs/design/*.html` are the living reference
   implementations; they must be updated in the same PR as any token change.
5. When the design system ports to Next.js, tokens move verbatim into a
   single global CSS file (`app/globals.css`) — Option A. Component code must
   keep referencing `--op-*` custom properties, never raw hex.
