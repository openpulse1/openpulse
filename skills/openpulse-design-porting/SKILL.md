---
name: openpulse-design-porting
description: Port the docs/design prototypes into the Next.js app with the v2 token contract (global CSS variables, light/dark themes, forbidden patterns) and wire them to live data. Use for any UI that implements a design prototype or new UI that must follow the design contract.
---
# Design Porting Skill

**Purpose:** How to port the `docs/design/*.html` prototypes into the Next.js app using Option A (global CSS token file) with live data.

## When to apply
- Building any `app/` page or component that implements a design prototype
- Adding new UI that must follow the v2 design contract
- Wiring mock prototype data to real tables

## Option A — the token contract (DESIGN.md §11)
Tokens move **verbatim** into one global CSS file, `app/globals.css`:
- `:root { ... }` — dark theme (default): `--op-bg:#111111`, `--op-surface:#1A1A1A`,
  `--op-border:#1F1F1F`, `--op-text-primary:#EEEEEE`, `--op-text-data:#FFFFFF`,
  `--op-text-label:#666666`, `--op-text-meta:#4A4A4A`, plus semantic
  `--op-brand:#C0392B`, `--op-positive:#16A34A`, `--op-negative:#C0392B`,
  `--op-neutral:#D97706`.
- `[data-theme="light"] { ... }` — the light overrides (`#F7F7F5` paper etc.).
- Component code references `var(--op-*)` **only**. No raw hex outside those two blocks —
  the prototypes enforce this and the port must too. Copy the exact values from
  `docs/design/DESIGN.md` §3, not from memory.

## Theme toggle in Next.js
The prototypes set `data-theme` on `<html>` and persist to `localStorage` key `op-theme`
(dark default). In Next.js:
1. Inline a tiny script in `app/layout.tsx` `<head>` (before hydration) that reads
   `localStorage.getItem('op-theme')` and sets `document.documentElement.dataset.theme` —
   otherwise light-theme users get a dark flash.
2. The toggle button is text-only with icon: shows `☀ LIGHT` in dark mode, `☾ DARK` in
   light mode (10px uppercase, `letter-spacing: 0.06em`, `--op-text-label`, hover
   `--op-text-primary`, no background/border). Match the prototypes exactly.
3. `suppressHydrationWarning` on `<html>` since the attribute is set pre-React.

## Tailwind alongside tokens
Keep Tailwind for layout (flex/grid/spacing); tokens own all color and type. Either map
tokens in `tailwind.config` `theme.extend.colors` (e.g. `'op-bg': 'var(--op-bg)'`) or use
arbitrary values (`text-[color:var(--op-text-label)]`). Never let a Tailwind palette
color (e.g. `text-red-500`) appear — that is hardcoded hex by another name.

## Wiring prototype sections to real data
| Prototype element | Data source |
|---|---|
| dashboard.html KPI strip (articles/entities/narratives) | `articles` count, `entities` count, `narrative_shifts` where `is_active` |
| dashboard.html sentiment heatmap (entity × day) | `sentiment_scores` (`avg_sentiment` per `entity_id` per `period_start`, `source='rss'`) |
| dashboard.html trend chart | `getSentimentTrajectory()` in `lib/ai/sentiment.ts` |
| dashboard.html feeds / signal rows | `articles` ordered `published_at desc`, entity names via `entity_mentions` |
| narratives.html shift rows + timeline | `narrative_shifts` (`shift_type`, `magnitude`, `narrative_tag`, `detected_at`) |
| iec-matrix.html party table sentiment/volume | `entities` (type `political_party`) joined to `sentiment_scores`; `getWeightedSentiment()` |
| sources.html RSS/YouTube health tables | `rss_feeds` (incl. `source_weight`, circuit-breaker fields) |
| agent.html query panel + brief | `POST /api/agent/chat` (SSE stream; see agent-prompt-patterns.md) |
| Existing route reference | `app/api/dashboard/signals`, `narratives`, `watchlist`, `emerging-signals` |

Client pages authenticate via Clerk; new dashboard API routes follow the
`getCurrentClientOrThrow` pattern (see api-security.md).

## Rules that survive the port (DESIGN.md §5 — the forbidden patterns)
No colored pills/badges for entities (plain text), no default row left-borders (2px bar
only when status IS the information), no nested cards, max 4px radius on containers /
0 on rows/tables/inputs, no gradients, no box-shadows (landing CTA glow excepted),
accent ≤10% of surface, statuses as 6px dot + plain text, only sanctioned animations
(2s pipeline pulse, 80ms hover, 100ms tooltip, landing count-up). Confidence scores are
always surfaced, never hidden — YouTube-derived sentiment shows its 0.4 cap.

## Common mistakes
- Porting a component but re-styling it "to look more finished" — the design must
  disappear; the intelligence must dominate.
- Copying only the dark theme and skipping `[data-theme="light"]` overrides.
- Fetching per-article sentiment and averaging client-side — the daily aggregates in
  `sentiment_scores` already exist; use them.
- Introducing a chart library for the trend chart — the prototype's hand-drawn SVG
  (Catmull-Rom smoothing) is the reference; port it, don't replace it.
- Forgetting `prefers-reduced-motion` guards on count-up/pulse animations.
