import { describe, expect, it } from "bun:test";

import {
  MAX_CAPTURE_LINES,
  captureSessionOutput,
  lastLines,
  parseCaptureLines,
} from "../capture.js";
import { createSessionRoutes } from "../routes.js";
import type { SessionProvider } from "../provider.js";
import type { SessionInfo, SessionServiceRegistry } from "../types.js";

const SEQ_42 = [
  ...Array.from({ length: 40 }, (_, i) => String(i + 1)),
  "SEQ_DONE_42",
  "$ ",
].join("\n");

/** A pane 24 rows high: only the last 24 lines of SEQ_42 are visible. */
const VISIBLE_24 = SEQ_42.split("\n").slice(-24).join("\n");

function harness(opts: { scrollback: boolean }) {
  const calls: string[] = [];
  const session: SessionInfo = {
    id: "sess-cap",
    name: "cap",
    status: "active",
    provider: "session-mock",
    createdAt: new Date().toISOString(),
  };
  const provider = {
    name: "session-mock",
    async get(id: string) {
      return id === session.id ? session : null;
    },
    async list() {
      return [session];
    },
    async capture(_id: string, options?: { lines?: number }) {
      calls.push(`capture:${options?.lines ?? "-"}`);
      return VISIBLE_24;
    },
    ...(opts.scrollback
      ? {
          async getScrollback(_id: string, lines: number) {
            calls.push(`scrollback:${lines}`);
            // tmux `capture-pane -S -N` returns N history lines plus the screen,
            // padded with empty rows below the cursor.
            return `${SEQ_42}\n\n\n`;
          },
        }
      : {}),
  } as unknown as SessionProvider;

  const registry: SessionServiceRegistry = {
    getProvider<T>() {
      return provider as unknown as T;
    },
    getProviderByName<T>() {
      return provider as unknown as T;
    },
    listProvidersForType() {
      return [{ pluginName: "session-mock", isDefault: true }];
    },
  };
  return { app: createSessionRoutes(registry), calls };
}

describe("BOFF-25784: capture with scrollback", () => {
  it("parses the lines query", () => {
    expect(parseCaptureLines(undefined)).toEqual({
      ok: true,
      lines: undefined,
    });
    expect(parseCaptureLines("")).toEqual({ ok: true, lines: undefined });
    expect(parseCaptureLines("60")).toEqual({ ok: true, lines: 60 });
    expect(parseCaptureLines(` ${MAX_CAPTURE_LINES} `)).toEqual({
      ok: true,
      lines: MAX_CAPTURE_LINES,
    });
    for (const bad of [
      "0",
      "-5",
      "1.5",
      "abc",
      String(MAX_CAPTURE_LINES + 1),
    ]) {
      expect(parseCaptureLines(bad).ok).toBe(false);
    }
  });

  it("lastLines drops trailing empty rows before taking the window", () => {
    expect(lastLines("a\nb\nc\n\n  \n", 2)).toBe("b\nc");
    expect(lastLines("a\r\nb\r\n", 5)).toBe("a\nb");
    expect(lastLines("\n\n", 3)).toBe("");
  });

  it("uses the provider scrollback when lines is given", async () => {
    const { app, calls } = harness({ scrollback: true });
    const res = await app.handle(
      new Request("http://localhost/sess-cap/capture?lines=60"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      output: string;
      lines: number;
      scrollback: boolean;
    };
    expect(calls).toEqual(["scrollback:60"]);
    expect(body.scrollback).toBe(true);
    expect(body.lines).toBe(60);
    const rows = body.output.split("\n");
    expect(rows[0]).toBe("1");
    expect(rows).toContain("SEQ_DONE_42");
    expect(rows).toHaveLength(42);
  });

  it("keeps the visible screen without lines (old behaviour)", async () => {
    const { app, calls } = harness({ scrollback: true });
    const res = await app.handle(
      new Request("http://localhost/sess-cap/capture"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ output: VISIBLE_24 });
    expect(calls).toEqual(["capture:-"]);
  });

  it("falls back to the screen when the provider has no scrollback", async () => {
    const { app, calls } = harness({ scrollback: false });
    const res = await app.handle(
      new Request("http://localhost/sess-cap/capture?lines=5"),
    );
    const body = (await res.json()) as { output: string; scrollback: boolean };
    expect(calls).toEqual(["capture:5"]);
    expect(body.scrollback).toBe(false);
    expect(body.output.split("\n")).toEqual([
      "38",
      "39",
      "40",
      "SEQ_DONE_42",
      "$ ",
    ]);
  });

  it("rejects a bad lines value with 400 and a clear message", async () => {
    const { app, calls } = harness({ scrollback: true });
    const res = await app.handle(
      new Request("http://localhost/sess-cap/capture?lines=0"),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "whole number",
    );
    expect(calls).toEqual([]);
  });

  it("captureSessionOutput passes through provider errors", async () => {
    const provider = {
      async capture() {
        return "";
      },
      async getScrollback() {
        throw new Error("tmux gone");
      },
    } as unknown as SessionProvider;
    await expect(captureSessionOutput(provider, "x", 3)).rejects.toThrow(
      "tmux gone",
    );
  });
});
