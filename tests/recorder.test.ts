/**
 * Terminal session recorder (BOFF-25792).
 */
import { describe, expect, it } from "bun:test";

import type { SessionOutputStream, SessionProvider } from "../src/provider.js";
import {
  type RecordingAnswer,
  type RecordingRequest,
  SessionRecorder,
  snapshotFrameData,
  splitChunk,
} from "../src/recorder.js";
import type { SessionInfo } from "../src/types.js";

const session: SessionInfo = {
  id: "s1",
  name: "s1",
  status: "active",
  provider: "fake",
  createdAt: new Date(0).toISOString(),
};

interface FakeProvider {
  provider: SessionProvider;
  emit(chunk: string): void;
  end(reason: string): void;
  setScreen(text: string): void;
  setAlive(alive: boolean): void;
  stopped: () => boolean;
}

function fakeProvider(
  opts: { stream?: boolean; streamFails?: boolean } = {},
): FakeProvider {
  let onData: ((chunk: string) => void) | null = null;
  let onEnd: ((reason: string) => void) | null = null;
  let screen = "$ ";
  let alive = true;
  let stopped = false;
  const base = {
    name: "fake",
    get: async () => (alive ? session : null),
    capture: async () => screen,
  };
  const stream = {
    streamOutput: async (
      _id: string,
      data: (chunk: string) => void,
      end: (reason: string) => void,
    ): Promise<SessionOutputStream> => {
      if (opts.streamFails) throw new Error("pipe-pane failed");
      onData = data;
      onEnd = end;
      return {
        stop: async () => {
          stopped = true;
        },
      };
    },
  };
  const provider = (opts.stream
    ? { ...base, ...stream }
    : base) as unknown as SessionProvider;
  return {
    provider,
    emit: (chunk) => onData?.(chunk),
    end: (reason) => onEnd?.(reason),
    setScreen: (text) => {
      screen = text;
    },
    setAlive: (value) => {
      alive = value;
    },
    stopped: () => stopped,
  };
}

function fakeBridge(
  answer: (req: RecordingRequest) => RecordingAnswer = () => ({ ok: true }),
) {
  const requests: RecordingRequest[] = [];
  return {
    requests,
    bridge: {
      sessionRecordingRequest: async (req: RecordingRequest) => {
        requests.push(structuredClone(req));
        return answer(req);
      },
    },
    frames: () => requests.flatMap((r) => (r.op === "append" ? r.frames : [])),
    finished: () => requests.filter((r) => r.op === "finished"),
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function recorderOf(
  provider: SessionProvider,
  bridge: {
    sessionRecordingRequest: (r: RecordingRequest) => Promise<RecordingAnswer>;
  },
  extra: Partial<ConstructorParameters<typeof SessionRecorder>[0]> = {},
) {
  return new SessionRecorder({
    sessionId: "s1",
    recordingId: "rec_1",
    cols: 100,
    rows: 30,
    provider,
    bridge,
    flushIntervalMs: 5,
    snapshotIntervalMs: 5,
    livenessIntervalMs: 10,
    ...extra,
  });
}

describe("splitChunk and snapshotFrameData", () => {
  it("splits long output without cutting a surrogate pair", () => {
    expect(splitChunk("abcdef", 4)).toEqual(["abcd", "ef"]);
    expect(splitChunk("ab😀cd", 3)).toEqual(["ab", "😀c", "d"]);
    expect(splitChunk("", 4)).toEqual([]);
  });

  it("turns a capture into a full redraw without the blank rows below", () => {
    expect(snapshotFrameData("one\ntwo\n\n  \n")).toBe(
      "\u001b[H\u001b[2Jone\r\ntwo",
    );
  });
});

describe("SessionRecorder in stream mode", () => {
  it("records the size, the current screen and every chunk, in order", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge);
    expect(await recorder.start()).toBe("stream");
    p.emit("\u001b[31mred\u001b[0m\r\n");
    p.emit("next");
    await wait(30);
    await recorder.stop();

    const frames = b.frames();
    expect(frames[0]).toMatchObject({
      seq: 0,
      streamType: "RESIZE",
      data: "100x30",
    });
    expect(frames[1]).toMatchObject({
      seq: 1,
      streamType: "OUTPUT",
      data: "\u001b[H\u001b[2J$ ",
    });
    expect(frames.slice(2).map((f) => f.data)).toEqual([
      "\u001b[31mred\u001b[0m\r\n",
      "next",
    ]);
    expect(frames.map((f) => f.seq)).toEqual([0, 1, 2, 3]);
    for (let i = 1; i < frames.length; i += 1) {
      expect(frames[i]!.offsetMs).toBeGreaterThanOrEqual(
        frames[i - 1]!.offsetMs,
      );
    }
    // A person's stop: the server closes the recording, the agent does not.
    expect(b.finished()).toHaveLength(0);
    expect(p.stopped()).toBe(true);
    expect(recorder.isRecording()).toBe(false);
    expect(recorder.status()).toMatchObject({
      mode: "stream",
      state: "stopped",
      framesSent: 4,
    });
  });

  it("finishes as COMPLETED when the stream ends with the session", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge();
    let stoppedReason = "";
    const recorder = recorderOf(p.provider, b.bridge, {
      onStopped: (reason) => {
        stoppedReason = reason;
      },
    });
    await recorder.start();
    p.emit("bye\r\n");
    p.end("pane closed");
    await wait(20);
    expect(b.finished()).toEqual([
      {
        op: "finished",
        recordingId: "rec_1",
        status: "COMPLETED",
        reason: "pane closed",
      },
    ]);
    expect(b.frames().some((f) => f.data === "bye\r\n")).toBe(true);
    expect(stoppedReason).toBe("pane closed");
  });

  it("stops at the size limit with a note in the recording", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge, {
      limits: { maxRecordingBytes: 2 * 1024 * 1024 },
    });
    await recorder.start();
    p.emit("x".repeat(2 * 1024 * 1024));
    await wait(40);
    expect(b.frames().at(-1)?.data).toContain("reached the 2 MiB limit");
    expect(b.finished()[0]).toMatchObject({
      status: "COMPLETED",
      reason: "size limit reached",
    });
    expect(recorder.isRecording()).toBe(false);
  });

  it("splits big output into frames and batches within the limits", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge);
    await recorder.start();
    p.emit("y".repeat(100 * 1024));
    await wait(40);
    await recorder.stop();
    const appends = b.requests.filter((r) => r.op === "append");
    expect(appends.length).toBeGreaterThan(1);
    for (const r of appends) {
      expect(
        Buffer.byteLength(JSON.stringify(r.op === "append" ? r.frames : [])),
      ).toBeLessThan(56 * 1024);
    }
    const total = b
      .frames()
      .filter((f) => f.data.startsWith("y"))
      .reduce((n, f) => n + f.data.length, 0);
    expect(total).toBe(100 * 1024);
  });

  it("rejects the start when the provider cannot stream", async () => {
    const p = fakeProvider({ stream: true, streamFails: true });
    const recorder = recorderOf(p.provider, fakeBridge().bridge);
    await expect(recorder.start()).rejects.toThrow("pipe-pane failed");
  });
});

describe("SessionRecorder in snapshot mode", () => {
  it("records each change of the screen as a redraw", async () => {
    const p = fakeProvider();
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge);
    expect(await recorder.start()).toBe("snapshot");
    await wait(15);
    p.setScreen("$ ls\nfile.txt\n$ ");
    await wait(30);
    await recorder.stop();
    const outputs = b
      .frames()
      .filter((f) => f.streamType === "OUTPUT")
      .map((f) => f.data);
    expect(outputs).toEqual([
      "\u001b[H\u001b[2J$ ",
      "\u001b[H\u001b[2J$ ls\r\nfile.txt\r\n$ ",
    ]);
  });

  it("finishes when the session is gone", async () => {
    const p = fakeProvider();
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge);
    await recorder.start();
    p.setAlive(false);
    await wait(40);
    expect(b.finished()[0]).toMatchObject({
      status: "COMPLETED",
      reason: "session ended",
    });
    expect(recorder.isRecording()).toBe(false);
  });
});

describe("SessionRecorder sending", () => {
  it("sends a failed batch again with the same seq numbers", async () => {
    const p = fakeProvider({ stream: true });
    let fail = 2;
    const b = fakeBridge((req) => {
      if (req.op === "append" && fail > 0) {
        fail -= 1;
        return { ok: false, error: { code: "RECORDING_UNAVAILABLE" } };
      }
      return { ok: true };
    });
    const recorder = recorderOf(p.provider, b.bridge, { flushIntervalMs: 2 });
    await recorder.start();
    p.emit("hello");
    await wait(80);
    await recorder.stop();
    const appends = b.requests.filter((r) => r.op === "append");
    expect(appends.length).toBeGreaterThanOrEqual(3);
    const firstSeqs =
      appends[0]!.op === "append" ? appends[0]!.frames.map((f) => f.seq) : [];
    const thirdSeqs =
      appends[2]!.op === "append" ? appends[2]!.frames.map((f) => f.seq) : [];
    expect(thirdSeqs.slice(0, firstSeqs.length)).toEqual(firstSeqs);
    expect(recorder.status().framesSent).toBe(3);
  });

  it("stops without a finished request when the server closed the recording", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge((req) =>
      req.op === "append"
        ? { ok: false, error: { code: "RECORDING_CLOSED", message: "ended" } }
        : { ok: true },
    );
    const recorder = recorderOf(p.provider, b.bridge);
    await recorder.start();
    await wait(30);
    expect(recorder.isRecording()).toBe(false);
    expect(b.finished()).toHaveLength(0);
    expect(p.stopped()).toBe(true);
  });

  it("fails the recording after too many failed sends", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge((req) =>
      req.op === "append"
        ? { ok: false, error: { code: "RATE_LIMITED" } }
        : { ok: true },
    );
    const recorder = recorderOf(p.provider, b.bridge, {
      flushIntervalMs: 1,
      limits: { maxSendFailures: 2 },
    });
    await recorder.start();
    await wait(60);
    expect(b.finished()[0]).toMatchObject({
      status: "FAILED",
      reason: "the server could not be reached",
    });
  });

  it("fails the recording when too much output waits for the server", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge((req) =>
      req.op === "append"
        ? { ok: false, error: { code: "RECORDING_UNAVAILABLE" } }
        : { ok: true },
    );
    const recorder = recorderOf(p.provider, b.bridge, {
      flushIntervalMs: 1_000,
      limits: { maxPendingBytes: 10 * 1024 },
    });
    await recorder.start();
    p.emit("z".repeat(20 * 1024));
    await wait(20);
    expect(b.finished()[0]).toMatchObject({ status: "FAILED" });
    expect(recorder.isRecording()).toBe(false);
  });

  it("is idempotent to stop twice", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge);
    await recorder.start();
    await Promise.all([recorder.stop(), recorder.stop()]);
    p.emit("after stop");
    await wait(10);
    expect(b.frames().some((f) => f.data === "after stop")).toBe(false);
  });

  it("closes the recording on the server when the agent shuts down", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge);
    await recorder.start();
    p.emit("held output");
    await recorder.shutdown();
    expect(b.frames().some((f) => f.data === "held output")).toBe(true);
    expect(b.finished()).toEqual([
      {
        op: "finished",
        recordingId: "rec_1",
        status: "COMPLETED",
        reason: "agent stopped",
      },
    ]);
    // The held output went out before the recording was closed.
    expect(b.requests[b.requests.length - 1]?.op).toBe("finished");
    expect(p.stopped()).toBe(true);
    expect(recorder.isRecording()).toBe(false);
  });

  it("sends nothing more after a person stopped it, even on shutdown", async () => {
    const p = fakeProvider({ stream: true });
    const b = fakeBridge();
    const recorder = recorderOf(p.provider, b.bridge);
    await recorder.start();
    await recorder.stop();
    await recorder.shutdown();
    expect(b.finished()).toHaveLength(0);
  });
});
