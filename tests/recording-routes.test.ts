/**
 * Session recording routes (BOFF-25792).
 */
import { describe, expect, it } from "bun:test";

import type { SessionOutputStream, SessionProvider } from "../src/provider.js";
import type { RecordingRequest } from "../src/recorder.js";
import {
  RecorderRegistry,
  createRecordingRoutes,
} from "../src/recording-routes.js";
import { createSessionRoutes } from "../src/routes.js";
import type { SessionInfo, SessionServiceRegistry } from "../src/types.js";

const session: SessionInfo = {
  id: "s1",
  name: "s1",
  status: "active",
  provider: "fake",
  createdAt: new Date(0).toISOString(),
};

function setup(
  opts: {
    bridge?: boolean;
    found?: boolean;
    streamFails?: boolean;
    getThrows?: boolean;
  } = {},
) {
  const requests: RecordingRequest[] = [];
  const provider = {
    name: "session-fake",
    get: async () => {
      if (opts.getThrows) throw new Error("provider down");
      return opts.found === false ? null : session;
    },
    capture: async () => "$ ",
    streamOutput: async (): Promise<SessionOutputStream> => {
      if (opts.streamFails) throw new Error("no pipe");
      return { stop: async () => undefined };
    },
  } as unknown as SessionProvider;
  const services: Record<string, unknown> = {
    "agent:bridge":
      opts.bridge === false
        ? { publishEvent: () => undefined }
        : {
            sessionRecordingRequest: async (req: RecordingRequest) => {
              requests.push(req);
              return { ok: true };
            },
          },
  };
  const registry: SessionServiceRegistry = {
    getProvider: <T>() => provider as T,
    getProviderByName: <T>() => provider as T,
    listProvidersForType: () => [
      { pluginName: "session-fake", isDefault: true },
    ],
    getService: <T>(plugin: string, name: string) =>
      services[`${plugin}:${name}`] as T | undefined,
  };
  const recorders = new RecorderRegistry();
  const app = createRecordingRoutes(registry, async () => provider, recorders);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { "content-type": "application/json" },
            }),
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };
  return { call, recorders, requests, registry };
}

describe("recording routes", () => {
  it("starts, reports and stops a recording", async () => {
    const t = setup();
    const started = await t.call("POST", "/s1/recording/start", {
      recordingId: "rec_1",
      cols: 120,
      rows: 40,
    });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      recording: true,
      mode: "stream",
      recordingId: "rec_1",
    });

    const again = await t.call("POST", "/s1/recording/start", {
      recordingId: "rec_1",
    });
    expect(again.status).toBe(200);
    const other = await t.call("POST", "/s1/recording/start", {
      recordingId: "rec_2",
    });
    expect(other.status).toBe(409);

    const state = await t.call("GET", "/s1/recording");
    expect(state.body).toMatchObject({
      recording: true,
      recordingId: "rec_1",
      sessionId: "s1",
    });
    expect(t.recorders.list()).toHaveLength(1);

    const stopped = await t.call("POST", "/s1/recording/stop", {
      recordingId: "rec_1",
    });
    expect(stopped.body).toMatchObject({ stopped: true, recording: false });
    expect((await t.call("GET", "/s1/recording")).body).toEqual({
      recording: false,
    });
    const resize = t.requests.flatMap((r) =>
      r.op === "append" ? r.frames : [],
    )[0];
    expect(resize).toMatchObject({ streamType: "RESIZE", data: "120x40" });
  });

  it("answers a stop with nothing to stop as stopped", async () => {
    const t = setup();
    expect((await t.call("POST", "/s1/recording/stop", {})).body).toEqual({
      stopped: true,
      recording: false,
    });
    await t.call("POST", "/s1/recording/start", { recordingId: "rec_1" });
    expect(
      (await t.call("POST", "/s1/recording/stop", { recordingId: "rec_9" }))
        .body,
    ).toEqual({
      stopped: true,
      recording: false,
    });
    expect(t.recorders.get("s1")?.isRecording()).toBe(true);
    await t.recorders.stopAll();
    expect(t.recorders.list()).toHaveLength(0);
  });

  it("refuses bad input", async () => {
    const t = setup();
    expect((await t.call("POST", "/s1/recording/start", {})).status).toBe(400);
    expect(
      (await t.call("POST", "/s1/recording/start", { recordingId: "bad id" }))
        .status,
    ).toBe(400);
    expect(
      (
        await t.call("POST", "/s1/recording/start", {
          recordingId: "rec_1",
          cols: 0,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.call("POST", "/s1/recording/start", {
          recordingId: "rec_1",
          rows: 2.5,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.call("POST", `/${"x".repeat(201)}/recording/start`, {
          recordingId: "rec_1",
        })
      ).status,
    ).toBe(400);
    expect((await t.call("GET", `/${"x".repeat(201)}/recording`)).status).toBe(
      400,
    );
    expect(
      (await t.call("POST", `/${"x".repeat(201)}/recording/stop`, {})).status,
    ).toBe(400);
  });

  it("tells the server to update an agent without the recording bridge", async () => {
    const t = setup({ bridge: false });
    const res = await t.call("POST", "/s1/recording/start", {
      recordingId: "rec_1",
    });
    expect(res.status).toBe(501);
    expect(String(res.body.message)).toContain("vibe update");
  });

  it("answers 404 for an unknown session and 500 when the provider fails", async () => {
    expect(
      (
        await setup({ found: false }).call("POST", "/s1/recording/start", {
          recordingId: "rec_1",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await setup({ getThrows: true }).call("POST", "/s1/recording/start", {
          recordingId: "rec_1",
        })
      ).status,
    ).toBe(500);
  });

  it("answers 501 when the provider cannot capture and keeps no recorder", async () => {
    const t = setup({ streamFails: true });
    const res = await t.call("POST", "/s1/recording/start", {
      recordingId: "rec_1",
    });
    expect(res.status).toBe(501);
    expect(String(res.body.message)).toContain(
      "session-fake could not capture this session",
    );
    expect(t.recorders.get("s1")).toBeUndefined();
  });

  it("is mounted on the session routes", async () => {
    const t = setup();
    const app = createSessionRoutes(t.registry);
    const res = await app.handle(new Request("http://localhost/s1/recording"));
    expect(await res.json()).toEqual({ recording: false });
  });

  it("closes every active recording on shutdown", async () => {
    const t = setup();
    await t.call("POST", "/s1/recording/start", { recordingId: "rec_1" });
    await t.recorders.stopAll();
    expect(t.recorders.list()).toHaveLength(0);
    expect(t.requests.filter((r) => r.op === "finished")).toEqual([
      {
        op: "finished",
        recordingId: "rec_1",
        status: "COMPLETED",
        reason: "agent stopped",
      },
    ]);
  });

  it("does not let an unreachable server hold the shutdown up", async () => {
    const recorders = new RecorderRegistry();
    // A stand-in that never settles, like a request to an unreachable server.
    const recorder = {
      shutdown: () => new Promise<never>(() => undefined),
    } as unknown as Parameters<RecorderRegistry["set"]>[1];
    recorders.set("s1", recorder);
    const started = Date.now();
    await recorders.stopAll("agent stopped", 20);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(recorders.list()).toHaveLength(0);
  });
});
