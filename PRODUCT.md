# Product

## Register

product

## Platform

web

## Users

Primary end-user is a **discretionary crypto futures trader** who runs Marodian's autonomous agent as a **copilot** alongside their own manual trades. They already understand leverage, PnL, funding, and liquidation; they don't need the market explained. What they want is a tireless AI second-self that hunts candidates, manages open risk, and closes positions by the rules — while they keep hands on the wheel and step in when they disagree.

Their context: checking the dashboard between their own trades, usually on desktop, often in a dim room during volatile sessions, glancing for a few seconds at a time and occasionally settling in to study performance. They need to answer two questions fast — *what is the agent doing right now*, and *is it any good* — and then get back to their own book.

Secondary audience is the **self-hosting operator** (the project today): the builder running the agent on a VPS, paper-first, tuning thresholds, and reading the learning output. The product is heading toward other discretionary traders, but every screen must still serve the person who owns the running instance and is responsible for the outcome.

## Product Purpose

Marodian is an LLM-driven autonomous USDT-M perpetual futures trading agent. The dashboard is its **supervisory surface**: it turns the agent's autonomous ReAct loop into something a human can read, trust, and steer in real time — live positions, mark-price PnL, screening candidates, cycle status, and the config that governs risk. It is also the place a trader intervenes: close a position the agent opened, tune a threshold, or flip from paper to live only when the evidence justifies it.

Paper mode is the default, on purpose. The dashboard's reason to exist is **legibility**: a discretionary trader will only let an autonomous agent near real money if they can see exactly what it's doing, why, and how it has performed. Success looks like a trader who glances at the dashboard mid-session and feels informed, not anxious — and who, over weeks, watches the agent get measurably better.

## Positioning

**The self-improving edge.** Every closed position feeds lessons that sharpen the next decision; the dashboard makes that learning loop visible. The single claim every screen reinforces is not "what is the bot doing now" but "what has it learned" — an agent that earns its place on the desk by compounding its own track record, proved on screen.

## Brand Personality

**Calm, precise, trustworthy.** Operator-grade, not crypto-bro. Confident without hype, quiet about real money because real money is serious. The reference is Linear: restrained, excellent typography, dense but never busy, craft you feel before you name it. The emotional goal is "I can trust this near real money, and I can see exactly what it's doing and why." Nothing should feel like it's selling; everything should feel like it's reporting.

## Anti-references

- **Generic AI/crypto purple-gradient-and-glass SaaS.** Shiny, glassy, marketing-y "token project" aesthetic that signals hype over substance and erodes trust the moment real money is involved.
- **Cluttered exchange firehose** (Binance/Bybit-style 40-widget dashboards). Busy, overwhelming, built for high-volume pros with no breathing room — the opposite of a calm supervisory surface.

## Design Principles

- **Make the learning loop visible.** Self-improvement is the positioning, so lessons, threshold evolution, and performance-over-time are first-class citizens with real estate — never a buried tab. If a visitor can't see the agent getting better, the product isn't telling its own story.
- **Calm over spectacle.** Restraint is how a tool signals seriousness with real money. Atmosphere — glow, motion, depth — earns its place only where it aids comprehension, never as decoration. The current vibrant "Aurora Terminal" look is the thing to deliberately quiet, not the thing to amplify.
- **Legible autonomy.** Every autonomous decision must be inspectable: what the agent saw, why it acted, what it expects to happen. A copilot relationship requires that the human can audit any move, fast.
- **Density without clutter.** Trading data is dense by nature; the craft is fitting a lot of signal into a calm frame — Linear's lesson — not spreading it thin across cards or cramming it into a firehose. Every pixel of density must pay for itself in legibility.
- **Trust through paper-first.** The default path proves the agent works before real money touches it. The dashboard reinforces earned confidence and never pressures go-live; the live toggle is deliberate, warned, and surrounded by evidence.

## Accessibility & Inclusion

**WCAG AA contrast is the pinned bar**: body text ≥ 4.5:1 and large text (≥18px, or bold ≥14px) ≥ 3:1 against its background, including muted/secondary text and placeholder text — the muted-gray-on-tinted-panel failure is explicitly out of bounds.

Other accommodations — `prefers-reduced-motion` (the current aurora drift, glow pulses, and mark animation are heavy), color-blind-safe PnL encoding (profit/loss not by color alone), and full keyboard operability — are **not yet pinned**. They will be revisited as the product moves toward a public audience; until then they are open, not decided.
