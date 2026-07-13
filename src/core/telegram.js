/**
 * telegram.js — Telegram bot transport + futures notifications.
 *
 * Transport (sendMessage / startPolling / live messages) is generic. Notification
 * helpers (notifyOpen / notifyClose / notifyLiquidationWarn) are futures-specific.
 * Token/chat/allowed-users come from env (.env via envcrypt) or user-config.json.
 */

import { log } from "./logger.js";
import { config } from "./config.js";

const API_BASE = "https://api.telegram.org/bot";

function botToken() { return process.env.TELEGRAM_BOT_TOKEN || ""; }
function chatId() { return process.env.TELEGRAM_CHAT_ID || ""; }
function allowedUserIds() {
  const raw = process.env.TELEGRAM_ALLOWED_USER_IDS || "";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export function isTelegramEnabled() { return Boolean(botToken() && chatId()); }

async function telegramApi(method, payload = {}) {
  const token = botToken();
  if (!token) return null;
  try {
    const res = await fetch(`${API_BASE}${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!data.ok) log("telegram_warn", `${method} failed: ${data.description || "unknown"}`);
    return data;
  } catch (error) {
    log("telegram_warn", `${method} error: ${error.message}`);
    return null;
  }
}

export async function sendMessage(text, chat = chatId()) {
  if (!chat) return null;
  return telegramApi("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true });
}

export const sendHTML = sendMessage;

/** Persist chat id from an inbound message into .env-style config (user-config.json). */
export async function rememberChatId(chat) {
  if (!chat || chat === chatId()) return;
  process.env.TELEGRAM_CHAT_ID = String(chat);
  try {
    const fs = await import("fs");
    const { repoPath } = await import("../../repo-root.js");
    const { writeJsonAtomic } = await import("./atomic-write.js");
    const p = repoPath("user-config.json");
    const u = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
    u.telegramChatId = String(chat);
    writeJsonAtomic(p, u);
  } catch { /* ignore */ }
}

export function isAuthorizedIncomingMessage(msg) {
  const chat = msg?.chat?.id;
  const userId = String(msg?.from?.id || "");
  const allowed = allowedUserIds();
  // If a chat id is pinned, only that chat is honored.
  if (chatId() && String(chat) !== String(chatId())) return false;
  // In group/supergroup, allowed-user gate applies.
  if ((msg?.chat?.type === "group" || msg?.chat?.type === "supergroup") && allowed.length && !allowed.includes(userId)) {
    return false;
  }
  return true;
}

// ─── Notifications ──────────────────────────────────────────────────────────
export async function notifyOpen(result) {
  if (!isTelegramEnabled()) return;
  const r = result || {};
  const emoji = r.side === "LONG" ? "🟢" : "🔴";
  const lines = [
    `${emoji} OPEN ${r.symbol} ${r.side} ${r.leverage}x`,
    `Entry ${r.entry_price} | Notional $${r.notional_usd}`,
    r.stop_loss_price ? `SL ${r.stop_loss_price}` : "",
    r.take_profit_price ? `TP ${r.take_profit_price}` : "",
    config.dryRun ? "⚠️ DRY RUN — simulated" : "",
  ].filter(Boolean);
  await sendMessage(lines.join("\n"));
}

export async function notifyClose(result) {
  if (!isTelegramEnabled()) return;
  const r = result || {};
  const win = (r.pnl_usd ?? 0) >= 0;
  const emoji = win ? "✅" : "❌";
  const lines = [
    `${emoji} CLOSE ${r.symbol} ${r.side || ""}`,
    `PnL $${r.pnl_usd} (${r.pnl_pct}%)`,
    r.reason ? `Reason: ${r.reason}` : "",
    config.dryRun ? "⚠️ DRY RUN — simulated" : "",
  ].filter(Boolean);
  await sendMessage(lines.join("\n"));
}

export async function notifyLiquidationWarn(symbol, side, distancePct) {
  if (!isTelegramEnabled()) return;
  await sendMessage(`⚠️ LIQUIDATION RISK ${symbol} ${side || ""} — liq within ${distancePct}%`);
}

export async function notifyCycleReport(title, text) {
  if (!isTelegramEnabled()) return;
  await sendMessage(`${title}\n\n${text}`);
}

// ─── Long-polling ───────────────────────────────────────────────────────────
let _offset = 0;
let _polling = false;
let _pollAbort = null;

export async function startPolling(onMessage) {
  if (!isTelegramEnabled() || _polling) return;
  _polling = true;
  log("telegram", `Polling enabled (chat ${chatId()})`);

  while (_polling) {
    try {
      _pollAbort = new AbortController();
      const res = await fetch(`${API_BASE}${botToken()}/getUpdates?offset=${_offset}&timeout=30`, {
        signal: _pollAbort.signal,
      });
      const data = await res.json();
      if (!data.ok) {
        log("telegram_warn", `getUpdates: ${data.description || "error"}`);
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      for (const update of data.result || []) {
        _offset = update.update_id + 1;
        const msg = update.message || update.callback_query?.message;
        if (msg?.text) {
          try { await onMessage({ text: msg.text, chatId: msg.chat?.id, userId: msg.from?.id, msg }); }
          catch (e) { log("telegram_warn", `onMessage error: ${e.message}`); }
        }
      }
    } catch (error) {
      if (error.name === "AbortError") break;
      log("telegram_warn", `poll error: ${error.message}`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  log("telegram", "Polling stopped");
}

export function stopPolling() {
  _polling = false;
  try { _pollAbort?.abort(); } catch { /* ignore */ }
}
