# Marodian

Autonomous USDT-M Futures trading agent (LLM-driven), ported from Meridian. Binance or Bybit,
one active at a time. Paper mode is the default. See `README.md` for the full architecture.

## Design Context

Authoritative source for design decisions: `PRODUCT.md` (read it before any UI work).

- **Register**: product — design serves the product (a monitoring + control dashboard, not marketing).
- **Platform**: web — single static `dashboard.html` served by `dashboard.js` (port `DASHBOARD_PORT`, default 8080, 127.0.0.1).
- **Primary user**: a discretionary crypto futures trader running Marodian as an AI copilot alongside their own manual trades.
- **Positioning**: the self-improving edge — every closed position feeds lessons that sharpen the next decision; the dashboard makes that learning loop visible.
- **Target feel**: calm, precise, trustworthy (Linear-derived: restrained, excellent type, dense but never busy). Cleaner / minimal — **not** the current vibrant "Aurora Terminal" look.
- **Anti-references**: generic AI/crypto purple-gradient-and-glass SaaS; cluttered exchange firehose (Binance/Bybit-style 40-widget dashboards).
- **A11y (pinned)**: WCAG AA contrast — body ≥ 4.5:1, large text ≥ 3:1, including muted/placeholder text.

### Constraints when editing the dashboard

- **Dashboard DOM contract** (see auto-memory `dashboard-dom-contract.md`): `dashboard.js` depends on
  the CSS-variable **names** and element **IDs/classes** in `dashboard.html`. Restyle freely, but do
  **not** rename those vars/IDs/classes, and leave the `<script>` block and `dashboard.js` untouched.
- Visual system is not yet captured in `DESIGN.md`; derive identity from the existing CSS variables in
  `dashboard.html` until a `DESIGN.md` exists.
