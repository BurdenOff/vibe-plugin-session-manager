/**
 * BOFF-33912: the session status line and doctor check call the agent through the
 * agent's authenticated `agentFetch` when it provides one.
 */
import { afterEach, describe, expect, it } from "bun:test";

import type {
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk/contract";

import { callAgent, createPlugin, sessionListFrom } from "../index.js";

const savedFetch = globalThis.fetch;
const savedUrl = process.env.AGENT_URL;

afterEach(() => {
  globalThis.fetch = savedFetch;
  if (savedUrl === undefined) delete process.env.AGENT_URL;
  else process.env.AGENT_URL = savedUrl;
});

describe("callAgent", () => {
  it("uses the agent's agentFetch when present", async () => {
    const paths: string[] = [];
    const res = await callAgent(
      {
        agentUrl: "http://127.0.0.1:3205",
        agentFetch: async (path) => {
          paths.push(path);
          return new Response("[]");
        },
      },
      "/api/sessions",
    );
    expect(res.status).toBe(200);
    expect(paths).toEqual(["/api/sessions"]);
  });

  it("falls back to a plain request for older agents", async () => {
    const urls: string[] = [];
    // Bun's `typeof fetch` also carries `preconnect`; the double only needs
    // the call signature, hence the cast below.
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response("[]");
    }) as typeof fetch;
    await callAgent({ agentUrl: "http://127.0.0.1:3205/" }, "/api/sessions");
    delete process.env.AGENT_URL;
    await callAgent(undefined, "/health");
    process.env.AGENT_URL = "http://127.0.0.1:3300";
    await callAgent(undefined, "/api/sessions");
    expect(urls).toEqual([
      "http://127.0.0.1:3205/api/sessions",
      "http://localhost:3005/health",
      "http://127.0.0.1:3300/api/sessions",
    ]);
  });
});

describe("session list shape (BOFF-33912)", () => {
  it("reads the agent's { sessions } answer and the older bare array", () => {
    expect(sessionListFrom({ sessions: [] })).toEqual([]);
    expect(sessionListFrom({ sessions: [{ id: "a" }] })).toEqual([{ id: "a" }]);
    expect(sessionListFrom([{ id: "b" }])).toEqual([{ id: "b" }]);
    expect(sessionListFrom({ sessions: "x" })).toBeNull();
    expect(sessionListFrom(null)).toBeNull();
    expect(sessionListFrom("[]")).toBeNull();
  });

  type Check = { name: string; ok: boolean; grade?: string; message: string };
  type Section = {
    render: (ctx: unknown) => Promise<string | null>;
    json: (ctx: unknown) => Promise<unknown>;
  };

  function contributors(): {
    section: Section;
    doctor: (ctx: unknown) => Promise<Check[]>;
  } {
    let section: Section | undefined;
    let doctor: ((ctx: unknown) => Promise<Check[]>) | undefined;
    // The plugin only reads `cliContributors` in onCliSetup; the rest of the
    // host and profile objects are not touched, hence the casts.
    const plugin = createPlugin({} as unknown as ProfileContext);
    plugin.onCliSetup?.(null, {
      cliContributors: {
        addStatusSection: (s: Section) => {
          section = s;
        },
        addDoctorCheck: (c: { run: (ctx: unknown) => Promise<Check[]> }) => {
          doctor = c.run;
        },
      },
    } as unknown as HostServices);
    if (!section || !doctor) throw new Error("contributors not registered");
    return { section, doctor };
  }

  const ctxAnswering = (body: unknown) => ({
    agentFetch: async () => Response.json(body),
  });

  it("doctor passes and status counts sessions on a healthy agent", async () => {
    const { section, doctor } = contributors();
    const healthy = ctxAnswering({ sessions: [{ id: "s1" }, { id: "s2" }] });
    expect(await doctor(healthy)).toEqual([
      { name: "Session manager", ok: true, message: "2 active session(s)" },
    ]);
    expect(await section.render(healthy)).toContain("2 active");
    expect(await section.render(ctxAnswering({ sessions: [] }))).toContain(
      "(none)",
    );
    expect(await section.json(healthy)).toEqual([{ id: "s1" }, { id: "s2" }]);
  });

  it("doctor warns with the next step when the answer has no list", async () => {
    const { doctor } = contributors();
    const [check] = await doctor(ctxAnswering({ unexpected: true }));
    expect(check?.ok).toBe(false);
    expect(check?.grade).toBe("warn");
    expect(check?.message).toContain("vibe update");
  });
});
