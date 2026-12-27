/**
 * Session output capture with scrollback (BOFF-25784).
 *
 * `GET /:id/capture` used to return only the visible screen, so a caller that
 * asked for more lines than the pane is tall (the MCP `sessions_output` tool
 * asks for 50, a pane is often 24 rows) lost the start of the output. When
 * the caller passes `?lines=N`, the route now reads the provider's scrollback
 * (`getScrollback`, e.g. `tmux capture-pane -S -N`) and returns the last N
 * lines. Without `lines` the route behaves as before and returns the screen.
 */

import type { SessionProvider } from "./provider.js";

/** Upper bound for `?lines=`; matches the service's sessionOutput limit. */
export const MAX_CAPTURE_LINES = 10_000;

export type CaptureLinesParse =
  { ok: true; lines: number | undefined } | { ok: false; error: string };

/**
 * Parse the optional `lines` query value. Absent or empty means "visible
 * screen only" (the old behaviour); anything else must be a whole number
 * from 1 to MAX_CAPTURE_LINES.
 */
export function parseCaptureLines(raw: unknown): CaptureLinesParse {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, lines: undefined };
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    return {
      ok: false,
      error: `lines must be a whole number from 1 to ${MAX_CAPTURE_LINES}`,
    };
  }
  const lines = Number.parseInt(text, 10);
  if (lines < 1 || lines > MAX_CAPTURE_LINES) {
    return {
      ok: false,
      error: `lines must be a whole number from 1 to ${MAX_CAPTURE_LINES}`,
    };
  }
  return { ok: true, lines };
}

/**
 * The last `lines` lines of `output`, ignoring the empty rows below the
 * cursor that a terminal capture pads the screen with. Without that trim a
 * half-empty screen would push real output out of the requested window.
 */
export function lastLines(output: string, lines: number): string {
  const rows = output.replace(/\r\n/g, "\n").split("\n");
  let end = rows.length;
  while (end > 0 && rows[end - 1]?.trim() === "") end--;
  return rows.slice(Math.max(0, end - lines), end).join("\n");
}

export interface CaptureResult {
  output: string;
  /** True when the output came from the provider's scrollback buffer. */
  scrollback: boolean;
}

/**
 * Capture a session's output. With `lines`, prefer the provider's scrollback
 * so output longer than one screen is complete; providers without scrollback
 * fall back to the visible screen, trimmed to `lines`.
 */
export async function captureSessionOutput(
  provider: Pick<SessionProvider, "capture" | "getScrollback">,
  sessionId: string,
  lines: number | undefined,
): Promise<CaptureResult> {
  if (lines === undefined) {
    return { output: await provider.capture(sessionId), scrollback: false };
  }
  if (typeof provider.getScrollback === "function") {
    const output = await provider.getScrollback(sessionId, lines);
    return { output: lastLines(output, lines), scrollback: true };
  }
  const output = await provider.capture(sessionId, { lines });
  return { output: lastLines(output, lines), scrollback: false };
}
