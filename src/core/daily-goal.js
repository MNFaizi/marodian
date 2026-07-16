/**
 * daily-goal.js — Compounding + daily profit-target money management.
 *
 * Two layers:
 *   • Pure core (this file's first half): session math + status evaluation,
 *     fully unit-tested with no I/O. Inputs are explicit (no module state).
 *   • I/O layer (added in the next task): getDailyGoalView / getEquityUsd /
 *     shouldBlockNewOpen / recordOpen — reads config + daily-goals.json.
 *
 * Design (see docs/superpowers/specs/2026-07-16-compounding-daily-target-design.md):
 * equity = wallet balance + unrealized PnL (live equity). Each UTC day the
 * baseline re-anchors to the current equity (compounding). New opens pause once
 * equity ≥ baseline × (1 + dailyTargetPct), optionally also at a daily max-loss.
 */

export function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/** YYYY-MM-DD for `date` in the given IANA timezone (null/empty = UTC). */
export function dayKeyFor(date, timezone) {
  const opts = { year: "numeric", month: "2-digit", day: "2-digit" };
  const fmt = new Intl.DateTimeFormat(
    "en-CA",
    timezone ? { ...opts, timeZone: timezone } : opts,
  );
  return fmt.format(date); // en-CA → YYYY-MM-DD
}

/**
 * Build a fresh session for `today` from a baseline. Pure.
 * cfg = { dailyTargetPct, dailyMaxLossPct }
 */
export function newSession(today, baseline, cfg = {}) {
  const base = round2(baseline);
  const targetPct = Number(cfg.dailyTargetPct ?? 0.1);
  const maxLossPct = cfg.dailyMaxLossPct != null ? Number(cfg.dailyMaxLossPct) : null;
  return {
    day: today,
    baseline_equity_usd: base,
    target_equity_usd: round2(base * (1 + targetPct)),
    max_loss_equity_usd: maxLossPct != null ? round2(base * (1 - maxLossPct)) : null,
    last_equity_usd: base,
    status: "active",
    opened_today: 0,
    baseline_set_at: new Date().toISOString(),
  };
}

/**
 * Return today's session, rolling over (baseline = current equity) if the stored
 * session is for a different day, or seeding the first-ever session.
 *   prevCurrent === null/undefined → first ever (baseline = startingBaselineUsd ?? equity)
 *   prevCurrent.day !== today      → rollover  (baseline = equity, compounds)
 *   prevCurrent.day === today      → reuse (no change)
 * Pure. Returns { current, rolled, prev }.
 */
export function rollOverIfNeeded(prevCurrent, today, equity, cfg = {}) {
  if (prevCurrent && prevCurrent.day === today) {
    return { current: prevCurrent, rolled: false, prev: null };
  }
  const baseline = prevCurrent
    ? round2(equity) // rollover: anchor to now
    : (cfg.startingBaselineUsd != null ? round2(cfg.startingBaselineUsd) : round2(equity)); // first ever
  return { current: newSession(today, baseline, cfg), rolled: !!prevCurrent, prev: prevCurrent || null };
}

/** Pure status from equity vs the session's thresholds. Target wins. */
export function evaluateStatus(equity, session) {
  const eq = Number(equity);
  if (eq >= session.target_equity_usd) return "target_hit";
  if (session.max_loss_equity_usd != null && eq <= session.max_loss_equity_usd) return "max_loss_hit";
  return "active";
}

export function isBlockStatus(status) {
  return status === "target_hit" || status === "max_loss_hit";
}

/** Progress 0..100 toward target, clamped. */
export function progressPct(equity, baseline, target) {
  if (target <= baseline) return 0;
  const raw = (Number(equity) - baseline) / (target - baseline) * 100;
  return Math.round(Math.min(100, Math.max(0, raw)));
}

/**
 * Equity (wallet balance + unrealized PnL), consistent across paper & live.
 * Live /fapi/v2/balance already includes unrealized PnL in margin_balance_usd;
 * paper's margin_balance_usd = balance + margin_used (excludes floating), so add
 * the open positions' unrealized PnL there. Pure.
 */
export function equityFromWalletAndPositions(wallet, positions = []) {
  const walletBal = Number(wallet?.margin_balance_usd) || 0;
  if (wallet?.paper) {
    const unreal = positions.reduce((s, p) => s + (Number(p.unrealized_pnl_usd) || 0), 0);
    return round2(walletBal + unreal);
  }
  return round2(walletBal);
}
