/**
 * Session recording routes (BOFF-25792), mounted under `/api/sessions`:
 *
 *   GET  /:id/recording         — Whether the session is being recorded here
 *   POST /:id/recording/start   — Start capturing for a recording { recordingId, cols?, rows? }
 *   POST /:id/recording/stop    — Send what is held and stop { recordingId? }
 *
 * The server calls start and stop; a person starts and stops a recording in
 * the app. The captured output goes to the server over the agent's bridge.
 */

import { Elysia } from "elysia";

import type { SessionProvider } from "./provider.js";
import {
  type RecordingBridge,
  type RecorderStatus,
  SessionRecorder,
} from "./recorder.js";
import type { SessionServiceRegistry } from "./types.js";

const RECORDING_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SESSION_ID_LENGTH = 200;
const MAX_TERMINAL_SIZE = 1000;
/** Longest a shutdown waits for the recorders to close their recordings. */
const SHUTDOWN_TIMEOUT_MS = 5_000;

/** The running recorders of one plugin instance, by session id. */
export class RecorderRegistry {
  private readonly recorders = new Map<string, SessionRecorder>();

  get(sessionId: string): SessionRecorder | undefined {
    return this.recorders.get(sessionId);
  }

  set(sessionId: string, recorder: SessionRecorder): void {
    this.recorders.set(sessionId, recorder);
  }

  /** Forget a recorder once it has stopped (only the one given). */
  release(sessionId: string, recorder: SessionRecorder): void {
    if (this.recorders.get(sessionId) === recorder) {
      this.recorders.delete(sessionId);
    }
  }

  list(): RecorderStatus[] {
    return [...this.recorders.values()].map((r) => r.status());
  }

  /**
   * Plugin or agent shutdown: every recorder sends what it holds and closes
   * its recording on the server (COMPLETED, "agent stopped"). The wait is
   * bounded so a server that cannot be reached never holds the shutdown up;
   * the server then closes the recording itself once the agent is gone.
   */
  async stopAll(
    reason = "agent stopped",
    timeoutMs = SHUTDOWN_TIMEOUT_MS,
  ): Promise<void> {
    const all = [...this.recorders.values()];
    this.recorders.clear();
    if (all.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([
      Promise.all(all.map((r) => r.shutdown(reason).catch(() => undefined))),
      deadline,
    ]);
    if (timer) clearTimeout(timer);
  }
}

function isRecordingBridge(value: unknown): value is RecordingBridge {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { sessionRecordingRequest?: unknown })
      .sessionRecordingRequest === "function"
  );
}

function sessionIdError(id: string): string | null {
  if (!id || id.length > MAX_SESSION_ID_LENGTH || /[\0\r\n]/.test(id)) {
    return "Invalid session id";
  }
  return null;
}

function terminalSize(value: unknown, fallback: number): number | null {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TERMINAL_SIZE
  ) {
    return null;
  }
  return value;
}

function bodyObject(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

export function createRecordingRoutes(
  serviceRegistry: SessionServiceRegistry,
  resolveProvider: (sessionId: string) => Promise<SessionProvider>,
  recorders: RecorderRegistry,
) {
  return new Elysia()
    .get("/:id/recording", ({ params, set }) => {
      const idError = sessionIdError(params.id);
      if (idError) {
        set.status = 400;
        return { error: idError };
      }
      const recorder = recorders.get(params.id);
      return recorder?.isRecording()
        ? { recording: true, ...recorder.status() }
        : { recording: false };
    })

    .post("/:id/recording/start", async ({ params, body, set }) => {
      const idError = sessionIdError(params.id);
      if (idError) {
        set.status = 400;
        return { error: idError };
      }
      const input = bodyObject(body);
      const recordingId = input.recordingId;
      if (typeof recordingId !== "string" || !RECORDING_ID.test(recordingId)) {
        set.status = 400;
        return { error: "BadRequest", message: "recordingId is required." };
      }
      const cols = terminalSize(input.cols, 80);
      const rows = terminalSize(input.rows, 24);
      if (cols === null || rows === null) {
        set.status = 400;
        return {
          error: "BadRequest",
          message: `cols and rows must be whole numbers from 1 to ${MAX_TERMINAL_SIZE}.`,
        };
      }

      const existing = recorders.get(params.id);
      if (existing?.isRecording()) {
        if (existing.recordingId === recordingId) {
          return { recording: true, ...existing.status() };
        }
        set.status = 409;
        return {
          error: "AlreadyRecording",
          message:
            "This session is already being recorded. Stop that recording first.",
        };
      }

      const bridge = serviceRegistry.getService?.<unknown>("agent", "bridge");
      if (!isRecordingBridge(bridge)) {
        set.status = 501;
        return {
          error: "AgentTooOld",
          message:
            "this agent cannot send recordings yet; update it with `vibe update`",
        };
      }

      let provider: SessionProvider;
      try {
        provider = await resolveProvider(params.id);
        const session = await provider.get(params.id);
        if (!session) {
          set.status = 404;
          return { error: "NotFound", message: "Session not found" };
        }
      } catch (err) {
        set.status = 500;
        return {
          error: "RecordingFailed",
          message: `the session could not be read: ${String(err)}`,
        };
      }

      const recorder = new SessionRecorder({
        sessionId: params.id,
        recordingId,
        cols,
        rows,
        provider,
        bridge,
        onStopped: () => recorders.release(params.id, recorder),
      });
      recorders.set(params.id, recorder);
      try {
        // status() carries the capture mode that start() settled on.
        await recorder.start();
        return { recording: true, ...recorder.status() };
      } catch (err) {
        await recorder.stop();
        recorders.release(params.id, recorder);
        set.status = 501;
        return {
          error: "CaptureUnavailable",
          message: `${provider.name} could not capture this session: ${String(err)}`,
        };
      }
    })

    .post("/:id/recording/stop", async ({ params, body, set }) => {
      const idError = sessionIdError(params.id);
      if (idError) {
        set.status = 400;
        return { error: idError };
      }
      const recordingId = bodyObject(body).recordingId;
      const recorder = recorders.get(params.id);
      if (
        !recorder ||
        (typeof recordingId === "string" &&
          recorder.recordingId !== recordingId)
      ) {
        // Nothing to stop here (already stopped, or another recording).
        return { stopped: true, recording: false };
      }
      await recorder.stop();
      recorders.release(params.id, recorder);
      return { stopped: true, recording: false, ...recorder.status() };
    });
}
