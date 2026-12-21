import { appendFile } from "fs/promises";

const DEBUG_PATH = "/tmp/opencode-skill-downloader-debug.log";
const FLUSH_INTERVAL_MS = 500;
const FLUSH_BATCH_SIZE = 50;

// Debug logging used to be appendFileSync() per skill (thousands of sync
// opens/writes on every boot). Buffer lines and flush asynchronously, and
// only when explicitly enabled: OPENCODE_SKILL_DOWNLOADER_DEBUG=1.
export const DEBUG_ENABLED =
  process.env.OPENCODE_SKILL_DOWNLOADER_DEBUG === "1" ||
  process.env.OPENCODE_SKILL_DOWNLOADER_DEBUG === "true";

let buffer: string[] = [];
let flushTimer: ReturnType<typeof setInterval> | undefined;
let flushing = false;

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => void flushDebugLog(), FLUSH_INTERVAL_MS);
  // Don't keep the process alive just to flush debug lines.
  flushTimer.unref?.();
}

export async function flushDebugLog(): Promise<void> {
  if (flushing || buffer.length === 0) return;
  flushing = true;
  const lines = buffer;
  buffer = [];
  try {
    await appendFile(DEBUG_PATH, lines.join(""));
  } catch {
    // Debug output must never break sync.
  } finally {
    flushing = false;
  }
}

export function debugLog(message: string): void {
  if (!DEBUG_ENABLED) return;
  buffer.push(`[${new Date().toISOString()}] ${message}\n`);
  if (buffer.length >= FLUSH_BATCH_SIZE) {
    void flushDebugLog();
  } else {
    scheduleFlush();
  }
}
