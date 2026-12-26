/**
 * Terminal session recorder (BOFF-25792).
 *
 * A person starts a recording in the app; the server then calls
 * `POST /api/sessions/:id/recording/start` on this plugin. The recorder
 * captures the session's output and sends it to the server in batches over
 * the agent's bridge (`agent/bridge`.sessionRecordingRequest, command
 * `session.recording`). It never sends keystrokes.
 *
 * Capture:
 * - `stream` — the provider streams the raw output (`streamOutput`, tmux
 *   `pipe-pane`). Colours, cursor moves and full-screen programs replay
 *   exactly as they were drawn.
 * - `snapshot` — a provider without a stream is captured with `capture()`
 *   once a second, and every change is recorded as a redraw of the screen.
 *
 * Sending: frames are batched (one request a second at most, or sooner when
 * a batch is full), one request at a time so the server receives them in
 * order. A batch that could not be delivered is sent again with the same
 * `seq` numbers, which the server ignores when they already arrived. The
 * server's `RECORDING_CLOSED` or `RECORDING_NOT_FOUND` stops the capture.
 *
 * The capture ends by itself when the session ends, the provider fails, the
 * recording reaches its size limit, or the server cannot be reached for too
 * long; the recorder then tells the server (`finished`).
 */

import type { SessionOutputStream, SessionProvider } from "./provider.js";

/** The part of the agent's `agent/bridge` service the recorder uses. */
export interface RecordingBridge {
  sessionRecordingRequest(
    request: RecordingRequest,
    signal?: AbortSignal,
  ): Promise<RecordingAnswer>;
}

export interface RecordingFrame {
  seq: number;
  offsetMs: number;
  streamType: "OUTPUT" | "RESIZE";
  data: string;
}

export type RecordingRequest =
  | { op: "append"; recordingId: string; frames: RecordingFrame[] }
  | {
      op: "finished";
      recordingId: string;
      status: "COMPLETED" | "FAILED";
      reason?: string;
    };

export type RecordingAnswer =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; error: { code: string; message?: string } };

export type RecordingMode = "stream" | "snapshot";

export type RecorderState = "recording" | "stopped";

export const RECORDER_LIMITS = {
  /** Most characters of output in one frame (a frame's JSON stays far below the server's 32 KiB). */
  maxFrameChars: 4 * 1024,
  /** Most frames in one request (the server's limit is 200). */
  maxFramesPerBatch: 150,
  /** Serialized frames in one request (the bridge allows 64 KiB). */
  maxBatchJsonBytes: 48 * 1024,
  /** Output recorded before the capture stops with a note. */
  maxRecordingBytes: 64 * 1024 * 1024,
  /** Output held while the server cannot be reached; above it the capture fails. */
  maxPendingBytes: 8 * 1024 * 1024,
  /** Consecutive failed sends after which the capture fails. */
  maxSendFailures: 30,
} as const;

const DEFAULT_FLUSH_MS = 1_000;
const DEFAULT_SNAPSHOT_MS = 1_000;
const DEFAULT_LIVENESS_MS = 5_000;
const MAX_BACKOFF_MS = 30_000;
/** Server codes that end the capture: the recording is closed or not ours. */
const FINAL_CODES: ReadonlySet<string> = new Set([
  "RECORDING_CLOSED",
  "RECORDING_NOT_FOUND",
  "BAD_REQUEST",
]);

export interface SessionRecorderOptions {
  sessionId: string;
  recordingId: string;
  cols: number;
  rows: number;
  provider: SessionProvider;
  bridge: RecordingBridge;
  /** Called once when the recorder has stopped, for whatever reason. */
  onStopped?: (reason: string) => void;
  /** Monotonic clock in ms (tests). */
  now?: () => number;
  flushIntervalMs?: number;
  snapshotIntervalMs?: number;
  livenessIntervalMs?: number;
  limits?: Partial<typeof RECORDER_LIMITS>;
}

export interface RecorderStatus {
  recordingId: string;
  sessionId: string;
  mode: RecordingMode;
  state: RecorderState;
  bytes: number;
  framesSent: number;
  startedAt: string;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Split text into pieces of at most `max` UTF-16 units, never inside a surrogate pair. */
export function splitChunk(text: string, max: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + max, text.length);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

/** A snapshot as a full redraw: cursor home, clear, then the lines. */
export function snapshotFrameData(capture: string): string {
  const lines = capture.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") {
    lines.pop();
  }
  return `\u001b[H\u001b[2J${lines.join("\r\n")}`;
}

export class SessionRecorder {
  readonly sessionId: string;
  readonly recordingId: string;
  private readonly provider: SessionProvider;
  private readonly bridge: RecordingBridge;
  private readonly now: () => number;
  private readonly limits: typeof RECORDER_LIMITS;
  private readonly flushIntervalMs: number;
  private readonly snapshotIntervalMs: number;
  private readonly livenessIntervalMs: number;
  private readonly onStopped?: (reason: string) => void;
  private readonly cols: number;
  private readonly rows: number;

  private mode: RecordingMode = "snapshot";
  private state: RecorderState = "recording";
  private startedAtMs = 0;
  private startedAtIso = new Date(0).toISOString();
  private seq = 0;
  private bytes = 0;
  private pendingBytes = 0;
  private framesSent = 0;
  private sendFailures = 0;
  private pending: RecordingFrame[] = [];
  private stream: SessionOutputStream | null = null;
  private lastSnapshot: string | null = null;
  private snapshotBusy = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotTimer: ReturnType<typeof setInterval> | null = null;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private sending: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private readonly abort = new AbortController();

  constructor(options: SessionRecorderOptions) {
    this.sessionId = options.sessionId;
    this.recordingId = options.recordingId;
    this.provider = options.provider;
    this.bridge = options.bridge;
    this.cols = options.cols;
    this.rows = options.rows;
    this.now = options.now ?? (() => performance.now());
    this.limits = { ...RECORDER_LIMITS, ...options.limits };
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_MS;
    this.snapshotIntervalMs = options.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_MS;
    this.livenessIntervalMs = options.livenessIntervalMs ?? DEFAULT_LIVENESS_MS;
    this.onStopped = options.onStopped;
  }

  /** Begin capturing; resolves with the capture mode once the first output is queued. */
  async start(): Promise<RecordingMode> {
    this.startedAtMs = this.now();
    this.startedAtIso = new Date().toISOString();
    this.queueFrame("RESIZE", `${this.cols}x${this.rows}`);

    if (typeof this.provider.streamOutput === "function") {
      this.stream = await this.provider.streamOutput(
        this.sessionId,
        (chunk) => this.onOutput(chunk),
        (reason) => void this.finish("COMPLETED", reason),
      );
      this.mode = "stream";
      // The stream only carries what is written from now on, so the screen
      // as it is now opens the recording.
      await this.takeSnapshot();
    } else {
      this.mode = "snapshot";
      await this.takeSnapshot();
      this.snapshotTimer = setInterval(
        () => void this.takeSnapshot(),
        this.snapshotIntervalMs,
      );
    }
    this.livenessTimer = setInterval(
      () => void this.checkSessionAlive(),
      this.livenessIntervalMs,
    );
    this.scheduleFlush();
    return this.mode;
  }

  status(): RecorderStatus {
    return {
      recordingId: this.recordingId,
      sessionId: this.sessionId,
      mode: this.mode,
      state: this.state,
      bytes: this.bytes,
      framesSent: this.framesSent,
      startedAt: this.startedAtIso,
    };
  }

  isRecording(): boolean {
    return this.state === "recording";
  }

  /**
   * Stop because a person stopped the recording: send what is held, then
   * release the capture. The server closes the recording itself.
   */
  async stop(): Promise<void> {
    await this.halt("stopped", null);
  }

  /**
   * Stop because the agent or the plugin is going away (update, restart,
   * reboot): send what is held, then close the recording on the server as
   * COMPLETED so nobody keeps seeing the Recording mark and a new recording
   * can be started at once.
   */
  async shutdown(reason = "agent stopped"): Promise<void> {
    await this.halt(reason, "COMPLETED");
  }

  private onOutput(chunk: string): void {
    if (this.state !== "recording" || chunk.length === 0) return;
    this.queueFrame("OUTPUT", chunk);
  }

  private queueFrame(streamType: "OUTPUT" | "RESIZE", data: string): void {
    if (this.state !== "recording") return;
    const pieces =
      streamType === "OUTPUT"
        ? splitChunk(data, this.limits.maxFrameChars)
        : [data];
    for (const piece of pieces) {
      const size = Buffer.byteLength(piece, "utf8");
      if (
        streamType === "OUTPUT" &&
        this.bytes + size > this.limits.maxRecordingBytes
      ) {
        const limitMiB = Math.round(
          this.limits.maxRecordingBytes / (1024 * 1024),
        );
        this.pushFrame(
          "OUTPUT",
          `\r\n[Recording stopped: it reached the ${limitMiB} MiB limit]\r\n`,
        );
        void this.finish("COMPLETED", "size limit reached");
        return;
      }
      this.bytes += size;
      this.pushFrame(streamType, piece);
    }
    if (this.pendingBytes > this.limits.maxPendingBytes) {
      void this.finish("FAILED", "the server could not be reached");
      return;
    }
    if (this.pendingFull()) void this.flush();
  }

  private pushFrame(streamType: "OUTPUT" | "RESIZE", data: string): void {
    const frame: RecordingFrame = {
      seq: this.seq,
      offsetMs: Math.max(0, Math.round(this.now() - this.startedAtMs)),
      streamType,
      data,
    };
    this.seq += 1;
    this.pending.push(frame);
    this.pendingBytes += jsonBytes(frame);
  }

  private pendingFull(): boolean {
    return (
      this.pending.length >= this.limits.maxFramesPerBatch ||
      this.pendingBytes >= this.limits.maxBatchJsonBytes
    );
  }

  private async takeSnapshot(): Promise<void> {
    if (this.state !== "recording" || this.snapshotBusy) return;
    this.snapshotBusy = true;
    try {
      const capture = await this.provider.capture(this.sessionId);
      if (this.state !== "recording") return;
      if (capture !== this.lastSnapshot) {
        this.lastSnapshot = capture;
        this.queueFrame("OUTPUT", snapshotFrameData(capture));
      }
    } catch {
      // A failed capture is checked by the liveness probe: the session may be gone.
    } finally {
      this.snapshotBusy = false;
    }
  }

  private async checkSessionAlive(): Promise<void> {
    if (this.state !== "recording") return;
    try {
      const session = await this.provider.get(this.sessionId);
      const status = session?.status;
      if (!session || status === "terminated" || status === "error") {
        await this.finish("COMPLETED", "session ended");
      }
    } catch {
      // The provider could not answer this time; the next probe tries again.
    }
  }

  private scheduleFlush(delayMs = this.flushIntervalMs): void {
    if (this.state !== "recording") return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().finally(() => {
        const backoff =
          this.sendFailures > 0
            ? Math.min(
                this.flushIntervalMs * 2 ** this.sendFailures,
                MAX_BACKOFF_MS,
              )
            : this.flushIntervalMs;
        this.scheduleFlush(backoff);
      });
    }, delayMs);
  }

  /** Send the held frames in order, one request at a time. */
  private flush(): Promise<void> {
    if (this.sending) return this.sending;
    this.sending = this.sendAll().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  private async sendAll(): Promise<void> {
    while (this.pending.length > 0) {
      const batch = this.takeBatch();
      const answer = await this.bridge.sessionRecordingRequest(
        { op: "append", recordingId: this.recordingId, frames: batch },
        this.abort.signal,
      );
      if (answer.ok) {
        this.pending.splice(0, batch.length);
        this.pendingBytes = this.pending.reduce(
          (sum, frame) => sum + jsonBytes(frame),
          0,
        );
        this.framesSent += batch.length;
        this.sendFailures = 0;
        continue;
      }
      if (FINAL_CODES.has(answer.error.code)) {
        // The recording was closed on the server (stopped, or removed).
        this.pending = [];
        this.pendingBytes = 0;
        void this.halt("closed by the server", null);
        return;
      }
      this.sendFailures += 1;
      if (this.sendFailures >= this.limits.maxSendFailures) {
        void this.finish("FAILED", "the server could not be reached");
      }
      return;
    }
  }

  private takeBatch(): RecordingFrame[] {
    const batch: RecordingFrame[] = [];
    let size = 0;
    for (const frame of this.pending) {
      const bytes = jsonBytes(frame);
      if (
        batch.length > 0 &&
        (batch.length >= this.limits.maxFramesPerBatch ||
          size + bytes > this.limits.maxBatchJsonBytes)
      ) {
        break;
      }
      batch.push(frame);
      size += bytes;
    }
    return batch;
  }

  /** The capture ended on the agent: send what is held and tell the server. */
  private finish(
    status: "COMPLETED" | "FAILED",
    reason: string,
  ): Promise<void> {
    return this.halt(reason, status);
  }

  private halt(
    reason: string,
    finishedStatus: "COMPLETED" | "FAILED" | null,
  ): Promise<void> {
    if (this.stopping) return this.stopping;
    this.state = "stopped";
    this.stopping = (async () => {
      if (this.flushTimer) clearTimeout(this.flushTimer);
      if (this.snapshotTimer) clearInterval(this.snapshotTimer);
      if (this.livenessTimer) clearInterval(this.livenessTimer);
      this.flushTimer = null;
      this.snapshotTimer = null;
      this.livenessTimer = null;
      const stream = this.stream;
      this.stream = null;
      if (stream) await stream.stop().catch(() => undefined);
      // Whatever is still held goes out first (a send in progress finishes).
      if (this.sending) await this.sending;
      if (this.pending.length > 0 && reason !== "closed by the server") {
        await this.flush();
      }
      if (finishedStatus) {
        await this.bridge
          .sessionRecordingRequest({
            op: "finished",
            recordingId: this.recordingId,
            status: finishedStatus,
            reason: reason.slice(0, 200),
          })
          .catch(() => undefined);
      }
      this.abort.abort();
      this.onStopped?.(reason);
    })();
    return this.stopping;
  }
}
