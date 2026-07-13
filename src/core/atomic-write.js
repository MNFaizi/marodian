/**
 * atomic-write.js — Race- and crash-safe file replacement for JSON state files.
 *
 * Direct `fs.writeFileSync(path, ...)` truncates the file to 0 bytes, then writes
 * the new content. There is a window (wider under disk pressure) in which the file
 * is empty or only partially written. A concurrent reader in another process —
 * e.g. the dashboard polling state.json while the agent saves it — then reads ""
 * and `JSON.parse("")` throws "Unexpected end of JSON input". A process killed
 * (SIGKILL/OOM) inside that window leaves the file permanently truncated.
 *
 * Writing to a sibling temp file and `rename`-ing over the target closes that
 * window: POSIX rename within a single filesystem is atomic, so a reader sees
 * either the previous complete file or the new one — never empty/partial. The
 * temp lives in the same directory as the target, guaranteeing same-filesystem.
 *
 * (fsync is intentionally skipped: the goal is eliminating the read/write race
 * and the truncated-on-kill case, not adding power-loss durability — which the
 * originals also lacked.)
 */

import fs from "fs";

/**
 * Write `data` (string | Buffer) to `file` atomically via temp-file + rename.
 * Throws on write/rename failure; callers wrap in try/catch as before.
 */
export function writeAtomic(file, data) {
  // pid-suffix avoids two writers clobbering the same temp; the temp is removed
  // on rename failure so a crash here leaves at most one orphan per file.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup of orphaned temp */ }
    throw err;
  }
}

/** JSON.stringify + atomic write. Mirrors the common `JSON.stringify(v, null, 2)` pattern. */
export function writeJsonAtomic(file, value, replacer = null, space = 2) {
  writeAtomic(file, JSON.stringify(value, replacer, space));
}
