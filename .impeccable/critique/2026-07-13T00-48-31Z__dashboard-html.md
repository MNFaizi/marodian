---
target: dashboard.html
total_score: 22
p0_count: 2
p1_count: 2
timestamp: 2026-07-13T00-48-31Z
slug: dashboard-html
---
---
target: dashboard.html
total_score: 22
p0_count: 2
p1_count: 2
---

# Critique · dashboard.html ("Aurora Terminal")

Method: dual-agent (A: design-review · B: detector-evidence). Browser visualization skipped — no browser-automation/mutation tool in this session; review from source + deterministic scan.

## Design Health Score

| # | Heuristic | Score | Key Issue |
|---|-----------|-------|-----------|
| 1 | Visibility of System Status | 3 | Mode + positions-staleness badges are good; no top-level "agent cycle / current action" headline |
| 2 | Match System / Real World | 3 | Finance-native terms (PnL, leverage, liq-dist, funding); no invented jargon |
| 3 | User Control and Freedom | 2 | Modal closes via ✕ + click-outside; **no Escape**, no focus trap, no undo on danger toggles |
| 4 | Consistency and Standards | 2 | Mixed button language — text, emoji (⚙ 💾 👁 🙈), ✓/✗ glyphs coexist |
| 5 | Error Prevention | 3 | Danger-toggle confirms for TESTNET/TRADE_MODE; JSON guards; decent |
| 6 | Recognition Rather Than Recall | 3 | KPIs always visible, filter chips persistent |
| 7 | Flexibility and Efficiency | 1 | **Zero keyboard shortcuts**, no cmd-k, no pause/refresh, fixed 2s/3s polling |
| 8 | Aesthetic and Minimalist Design | 2 | Coherent craft but overdecorated and the **wrong direction** vs PRODUCT.md |
| 9 | Error Recovery | 2 | `.cfg-err` surfaces config errors; every poll silently swallows failures — stalls look frozen |
| 10 | Help and Documentation | 1 | A few `title` attrs (not real tooltips); no onboarding, glossary, or first-run |
| **Total** | | **22/40** | **Acceptable** (significant work before users are happy) |

## Anti-Patterns Verdict — does this look AI-made?

Yes, loudly — and specifically like the **2026 AI default neon trading desk**, which is the exact anti-reference named in PRODUCT.md. The detector and the design review agree on the tell that overlaps.

**LLM assessment.** Nearly every Impeccable absolute ban fires, with line evidence:
- **Gradient text ×3** — brand name `linear-gradient(118deg,#fff,#c4b5fd,#67e8f9)` clip-text (L112-113); hero label `linear-gradient(90deg,#a78bfa,#22d3ee)` (L182-183); hero value `linear-gradient(120deg,#fff,#c4b5fd,#67e8f9)` (L188-189).
- **Glassmorphism as default** — every `.card` `backdrop-filter: blur(14px) saturate(135%)` (L207-208); topbar `blur(18px)` (L88); badges `blur(6px)` (L132); toast `blur(14px)` (L339). No non-glass surface exists.
- **Side-stripe borders** — `.toast { border-left: 3px solid var(--gold) }` (L340); iridescent card top-hairline `::before` (L213-217); 3px gradient bar before every `h2` `::before` (L229-233).
- **Hero-metric template** — `.kpi.hero`: oversized Equity number + gradient label + gradient value + gradient underline (L180-194). Textbook.
- **Identical card grid** — six same-radius/header `.card`s in `main.grid` + two `.row2` pairs (L500-535).
- **Tiny-tracked uppercase eyebrows on every section** — `.kpi .label` 10px/.14em (L173); `h2` 11px/.16em (L224); `.eq-caption` 10.5px/.1em (L285); `.badge` 10.5px/.14em (L129); `.cfg-label` 11px/.04em (L409).
- **Text overflow / truncation** — `.instr { max-width:220px; overflow:hidden; text-overflow:ellipsis }` (L276) truncates the agent's reasoning — directly violates the "legible autonomy" principle.

The ambient layer itself — drifting aurora `body::before` (L64-72, 24s infinite), film-grain SVG noise `body::after` (L74-78), pulsing brand mark (L107), live pulse (L140) — is the "crypto purple-gradient-and-glass SaaS" anti-reference (PRODUCT.md). The CSS header literally self-labels "vibrant trading desk" (L14), contradicting the "Calm over spectacle" principle.

**Deterministic scan.** `detect.mjs` → 2 findings, exit 2:
- `side-tab` (warning, L340): `.toast { border-left: 3px solid var(--gold) }` — **corroborates the design review's side-stripe call on the same element. Not a false positive**; the toast accent is borderline-acceptable OS-notification convention but it is also literally the banned side-stripe, and the easy fix (full border or a leading icon) costs nothing.
- `em-dash-overuse` (warning, file-level "9 em-dashes"): **false positive.** The `—` is the dashboard's numeric N/A placeholder (`id="kEquity">—</div>`, `fmt(... ? "—" : ...)`) — a trading-desk convention, not prose cadence. Remaining `—` sit in JS comments and CSS section banners. Dropped.

The detector is narrow (anti-pattern tells only); it did **not** catch the bigger problems below — gradient text, glassmorphism, the hero-metric template, eyebrow overload, cognitive overload, and the contrast failures are all LLM-only catches.

**Visual overlays.** None — browser automation/mutation unavailable in this session. No user-visible overlay; fallback is this source + detector report.

## Overall Impression

Real craft in the numbers (tabular-nums, a genuinely good staleness badge, full reduced-motion respect) — and the entire atmospheric layer is pointed the wrong way. The surface sells hype; PRODUCT.md sells seriousness. The single biggest opportunity: **delete the decoration and spend the freed-up weight on the actual positioning** — the learning loop, which is currently invisible.

## What's Working

1. **Positions staleness badge** (L511; JS L857-866) — a 1s ticker that ages the feed so a stall reads as "lag," not "wrong calc," with graduated 4s/10s thresholds. Tier-1 UX craft, rare in trading dashboards.
2. **Dense numeric legibility** — `font-variant-numeric: tabular-nums` on `.num`/`.clock`/`.kpi .val` (L122/178/272); compact `ago()`/`holdMin()`/`money()`/`pct()` helpers (L570-588). Density is engineered, not accidental.
3. **`prefers-reduced-motion` fully respected** (L392-394) — which makes the contrast failures sting more; the a11y awareness is real.

## Priority Issues

**[P0] WCAG AA contrast failure on `--muted-2: #686f96` (L26).**
Why: ≈3.7:1 over the effective panel bg; AA needs 4.5:1. Used on `th` headers at 10px (L251), log timestamps `.lts` at 12px (L308), `.eq-zero` at 10.5px (L287), and `.empty` states at 15px (L331) — the most-read secondary text. PRODUCT.md names this exact "muted-gray-on-tinted-panel" failure as out of bounds, and the primary user works in a dim room.
Fix: raise `--muted-2` toward ~`#8b91b8` to clear 4.5:1, or reassign those four sites to `--muted` (#9aa1c4, ≈7:1). Recheck `th` under its translucent `rgba(20,22,40,.85)` — opacity lets the aurora glow through.
Suggested command: `/impeccable harden`

**[P0] The Aurora/glass/gradient aesthetic IS the named anti-reference.**
Why: aurora drift (L64-72), film grain (L74-78), glass on every surface (L88/207), gradient text ×3 (L112/182/188), card hairline + h2 gradient bar (L213/229), pulsing mark (L107) + live pulse (L140). Directly inverts "Calm, precise, trustworthy" and "Calm over spectacle… the thing to deliberately quiet." The product's differentiator is seriousness; the surface signals hype.
Fix: delete `body::before`/`body::after`; replace `.card` backdrop-filter with opaque panels; flatten brand/hero text to solid `--text`; remove card `::before` hairline and h2 `::before` bar; keep at most one quiet violet accent as a 1px focus/active state, not a glow.
Suggested command: `/impeccable quieter`

**[P1] Go-live has no calibrated friction.**
Why: live state is a pulsing badge (L140) + a `window.confirm` buried in the config modal (L888-890) — two lines of browser chrome, no paper-track-record summary, no evidence frame. Highest-stakes moment in real-money software; PRODUCT.md requires "deliberate, warned, and surrounded by evidence."
Fix: replace `window.confirm` with a full-screen gate panel (win rate, realized PnL, sample size, max drawdown, the specific risks of the target mode); require a typed confirmation or held button; wire the dashboard live badge to this gate, not the config modal.
Suggested command: `/impeccable harden`

**[P1] Cognitive overload — 7-KPI strip (L490-496), 11-column positions table (L646-660), up to 15 filter chips (L718-723).**
Why: blows past chunking (≤4) and working-memory limits. The primary user gets "a few seconds at a time" (PRODUCT.md) and cannot find the answer in a glance; nothing is bigger by importance, only by accident of the gradient hero.
Fix: cut KPIs to ≤4 (Equity, Return, Open, Win rate), demote the rest into their cards; freeze Symbol+Side as sticky left columns and fold secondary metrics (Peak/Age/SL-TP) into an expandable row; cap visible chips at ~4 behind a "more" group with a sensible default active set.
Suggested command: `/impeccable distill`

**[P2] Loss aesthetics undermine gravity.**
Why: `.pos`/`.neg` glow via `text-shadow: 0 0 14px …` (L274-275) makes a realized loss read like a slot-machine payoff; liquidation-distance ≤15% reuses generic `.neg` on one cell (L657); equity-curve direction is color-only (L708).
Fix: drop the PnL text-shadow; give liq-distance ≤15% a dedicated warning pill/row with icon + label; add a label or dashed texture to the equity curve so direction survives color-blindness.
Suggested command: `/impeccable clarify`

## Persona Red Flags

**Alex (power user, keyboard/efficiency)** — glance at status, intervene fast.
- No keyboard shortcuts anywhere; no cmd-k, no `accesskey`, no skip links.
- Escape does not close the config modal; no focus trap (`#cfgModal` has no `role="dialog"`/`aria-modal`, L540).
- Filter chips are `<span>`s with `onclick` only (L772/777) — not buttons, not keyboard-toggleable.
- Fixed 2s/3s polling (L842); no pause/refresh/"jump to latest" — can't throttle while trading their own book.

**Sam (a11y, keyboard-only, contrast, color-alone)** — read status without a mouse.
- The P0 contrast failures hit the exact text Sam reads most (headers, timestamps, empty states).
- Filter chips non-focusable (L772) — Sam cannot filter the log at all by keyboard.
- No `:focus-visible` ring; `button.btn` styles `:hover` only (L151) — keyboard focus invisible against glass.
- `<html lang="id">` (L2) on an all-English UI — screen readers pronounce English with Indonesian phonology.
- Emoji-as-label buttons (👁 reveal L1054, ✕ close, 💾 save); secret-reveal toggles state by emoji.
- Equity-curve direction color-only (L708); LONG/SHORT pills lean on hue (text carries it, barely).

**The Discretionary Copilot Trader (PRODUCT.md primary)** — between own trades, dim room, 2-second glances; wants "what is it doing" + "is it any good."
- "What is it doing right now" has no headline — current cycle/intent is buried in a firehose 600-line log across 15 categories; the Decisions card sits below the fold (L527).
- "Is it any good" and the positioning ("self-improving edge") are not first-class: lessons exist only as a log-category color (orange, L721). **No lessons card, no threshold-evolution view, no performance-over-time panel** — the "buried tab" PRODUCT.md forbids. The hero is Equity (a vanity stock number), not learning.
- Saturated neon + aurora over a multi-hour dim-room session = fatigue and glare, fighting the glance model.

## Minor Observations

- `<html lang="id">` (L2) → `lang="en"`.
- `.kpi` uses `border-radius:0` (L164) — flat ledger strip next to rounded glass cards: two contradictory surface languages in one masthead.
- `.brand small` (L482) and `.instr` ellipsis hide context; instruction truncation violates "legible autonomy."
- Every poll silently swallows errors (`/* transient */` L633/663/691/764/808/834); no offline banner — a dead agent looks identical to a quiet one.
- Equity curve (L694-715) has no axis labels, time scale, or hover/tooltip — weak evidence for "is it any good."
- `.kpi.hero::after` gradient hairline (L191-194) is pure decoration — a quieter tell, but a tell.

## Questions to Consider

1. If positioning is "the self-improving edge," why does Equity own the hero slot while lessons, threshold evolution, and performance-over-time are absent as surfaces? What if the hero were "edge earned from lessons applied this week"?
2. If you deleted the aurora drift, film grain, gradient text, glass blur, pulsing mark, and gradient hairlines, what would actually get worse for the user? If "nothing functional," what is the decoration paying for — trust, or against it?
3. Going live is a `confirm()` behind a neon pulse. For real money, would a full-screen "prove it" gate showing your paper track record be the single feature most likely to earn the trust the brand claims to sell?
