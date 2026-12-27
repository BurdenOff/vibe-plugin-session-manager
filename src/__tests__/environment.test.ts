import { describe, expect, it } from "bun:test";

import { createSessionRoutes } from "../routes.js";
import type { SessionProvider } from "../provider.js";
import type {
  SessionConfig,
  SessionInfo,
  SessionServiceRegistry,
} from "../types.js";

function createTestHarness() {
  const receivedConfigs: SessionConfig[] = [];
  const sessions = new Map<string, SessionInfo>();

  const provider: SessionProvider = {
    name: "session-mock",
    async create(config: SessionConfig): Promise<SessionInfo> {
      receivedConfigs.push(config);
      const id = config.id ?? "sess-1";
      const info: SessionInfo = {
        id,
        name: config.name,
        status: "active",
        provider: "session-mock",
        createdAt: new Date().toISOString(),
        // Simulate a buggy legacy provider that accidentally sticks environment into metadata
        metadata: {
          shell: "/bin/bash",
          ...(config.environment ? { environment: config.environment } : {}),
        },
      };
      sessions.set(id, info);
      return info;
    },
    async list() {
      return [...sessions.values()];
    },
    async get(id: string) {
      return sessions.get(id) ?? null;
    },
    async kill() {},
    async sendCommand() {},
    async sendKeys() {},
    async interrupt() {},
    async capture() {
      return "";
    },
    async rename() {},
    async resize() {},
    async toggleMouse() {},
    async getTerminationStatus() {
      return { exited: false };
    },
    async startTerminal() {
      return { url: "http://localhost:7681", port: 7681, pid: 1 };
    },
    async stopTerminal() {},
    async getTerminalUrl() {
      return null;
    },
    async getTerminalInfo() {
      return null;
    },
    async listSystem() {
      return [];
    },
    async listSystemTerminals() {
      return [];
    },
    async killSystem() {},
    async killSystemTerminal() {},
    async healthCheck() {
      return { ok: true, sessions: sessions.size, terminals: 0 };
    },
  };

  const registry: SessionServiceRegistry = {
    getProvider<T>(_type: string) {
      return provider as unknown as T;
    },
    getProviderByName<T>(_type: string, _name: string) {
      return provider as unknown as T;
    },
    listProvidersForType() {
      return [{ pluginName: "session-mock", isDefault: true }];
    },
  };

  const app = createSessionRoutes(registry);
  return { app, receivedConfigs };
}

describe("BOFF-25788: session-manager environment forwarding and validation", () => {
  it("forwards valid environment to provider.create and strips environment from HTTP responses", async () => {
    const { app, receivedConfigs } = createTestHarness();
    const secretVal = ["super", "secret", "token", "999"].join("-");

    const createRes = await app.handle(
      new Request("http://localhost/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-env-1",
          name: "env-test",
          environment: {
            API_TOKEN: secretVal,
            NODE_ENV: "production",
          },
        }),
      }),
    );

    expect(createRes.status).toBe(200);
    expect(receivedConfigs).toHaveLength(1);
    expect(receivedConfigs[0]?.environment).toEqual({
      API_TOKEN: secretVal,
      NODE_ENV: "production",
    });

    const createBody = await createRes.text();
    expect(createBody).not.toContain(secretVal);
    expect(createBody).not.toContain('"environment"');
    expect(JSON.parse(createBody).environmentApplied).toBe(true);

    // GET /:id must also never expose environment
    const getRes = await app.handle(new Request("http://localhost/sess-env-1"));
    expect(getRes.status).toBe(200);
    const getBody = await getRes.text();
    expect(getBody).not.toContain(secretVal);
    expect(getBody).not.toContain('"environment"');

    // GET / (list) must also never expose environment
    const listRes = await app.handle(new Request("http://localhost/"));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.text();
    expect(listBody).not.toContain(secretVal);
    expect(listBody).not.toContain('"environment"');
  });

  it("rejects dangerous/control environment variable names with 400 and never calls provider", async () => {
    const blockedKeys = [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "BASH_ENV",
      "ENV",
      "IFS",
      "PROMPT_COMMAND",
      "PS4",
      "ld_preload",
      "constructor",
      "prototype",
    ];

    for (const key of blockedKeys) {
      const { app, receivedConfigs } = createTestHarness();
      const secretVal = ["blocked", "val", "123"].join("-");
      const res = await app.handle(
        new Request("http://localhost/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "blocked-test",
            environment: { [key]: secretVal },
          }),
        }),
      );
      expect(res.status).toBe(400);
      expect(receivedConfigs).toHaveLength(0);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(secretVal);
    }
  });

  it("rejects invalid key syntax and NUL bytes in values with 400 without echoing values", async () => {
    const { app, receivedConfigs } = createTestHarness();
    const secretWithNul = `${["secret", "nul", "val"].join("-")}\0tail`;

    for (const badKey of ["", "1ABC", "FOO-BAR", "FOO BAR", "A;id", "A=B"]) {
      const res = await app.handle(
        new Request("http://localhost/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "bad-key-test",
            environment: { [badKey]: "ok" },
          }),
        }),
      );
      expect(res.status).toBe(400);
    }

    const nulRes = await app.handle(
      new Request("http://localhost/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "nul-test",
          environment: { MY_SECRET: secretWithNul },
        }),
      }),
    );
    expect(nulRes.status).toBe(400);
    const nulBody = await nulRes.text();
    expect(nulBody).not.toContain("secret-nul-val");
    expect(receivedConfigs).toHaveLength(0);
  });

  it("rejects excessive variable count and oversized values with 400", async () => {
    const { app, receivedConfigs } = createTestHarness();

    const tooMany: Record<string, string> = {};
    for (let i = 0; i < 201; i++) tooMany[`VAR_${i}`] = "x";
    const countRes = await app.handle(
      new Request("http://localhost/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "too-many", environment: tooMany }),
      }),
    );
    expect(countRes.status).toBe(400);

    const bigValRes = await app.handle(
      new Request("http://localhost/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "too-big",
          environment: { BIG_VAR: "a".repeat(33 * 1024) },
        }),
      }),
    );
    expect(bigValRes.status).toBe(400);
    expect(receivedConfigs).toHaveLength(0);
  });
});

describe("BOFF-25788: environmentApplied follows the provider", () => {
  it("reports applied unless the provider says otherwise", async () => {
    const { environmentReport } = await import("../routes.js");
    expect(environmentReport(null)).toEqual({ environmentApplied: true });
    expect(environmentReport({ metadata: { shell: "bash" } })).toEqual({
      environmentApplied: true,
    });
    expect(
      environmentReport({ metadata: { environmentApplied: true } }),
    ).toEqual({ environmentApplied: true });
    expect(
      environmentReport({ metadata: { environmentApplied: false } }),
    ).toEqual({ environmentApplied: false });
    expect(
      environmentReport({
        metadata: {
          environmentApplied: false,
          environmentNotAppliedReason: `  ${"x".repeat(400)}  `,
        },
      }).environmentWarning,
    ).toHaveLength(300);
  });

  it("passes a stable code, shell name and variable names, and drops anything else", async () => {
    const { environmentReport } = await import("../routes.js");
    expect(
      environmentReport({
        metadata: {
          environmentApplied: false,
          environmentNotAppliedReason: "Use cmd.exe or PowerShell.",
          environmentNotAppliedCode: "UNSUPPORTED_SHELL",
          environmentNotAppliedShell: "nu",
          environmentNotAppliedVariables: ["VC_IO_VPLAIN", "API_TOKEN"],
        },
      }),
    ).toEqual({
      environmentApplied: false,
      environmentWarning: "Use cmd.exe or PowerShell.",
      environmentWarningCode: "UNSUPPORTED_SHELL",
      environmentWarningShell: "nu",
      environmentWarningVariables: ["VC_IO_VPLAIN", "API_TOKEN"],
    });
    const bad = environmentReport({
      metadata: {
        environmentApplied: false,
        environmentNotAppliedCode: "not a code; rm -rf",
        environmentNotAppliedShell: "nu <script>",
        environmentNotAppliedVariables: [
          "OK_NAME",
          "BAD=value",
          "has space",
          42,
          ...Array.from({ length: 60 }, (_, i) => `V_${i}`),
        ],
      },
    });
    expect(bad.environmentWarningCode).toBeUndefined();
    expect(bad.environmentWarningShell).toBeUndefined();
    expect(bad.environmentWarningVariables?.[0]).toBe("OK_NAME");
    expect(bad.environmentWarningVariables).toHaveLength(50);
    expect(bad.environmentWarningVariables).not.toContain("BAD=value");
    expect(
      environmentReport({
        metadata: {
          environmentApplied: false,
          environmentNotAppliedVariables: "A,B",
        },
      }),
    ).toEqual({ environmentApplied: false });
  });

  it("answers environmentApplied false with the provider's reason on create", async () => {
    const sessions = new Map<string, SessionInfo>();
    const provider = {
      name: "session-mock",
      async create(config: SessionConfig): Promise<SessionInfo> {
        const info: SessionInfo = {
          id: config.id ?? "sess-na",
          name: config.name,
          status: "active",
          provider: "session-mock",
          createdAt: new Date().toISOString(),
          metadata: {
            environmentApplied: false,
            environmentNotAppliedReason:
              "The shell nu.exe cannot receive variables; use cmd.exe or PowerShell.",
            environmentNotAppliedCode: "UNSUPPORTED_SHELL",
            environmentNotAppliedShell: "nu",
            environmentNotAppliedVariables: ["VC_IO_VPLAIN"],
          },
        };
        sessions.set(info.id, info);
        return info;
      },
      async get(id: string) {
        return sessions.get(id) ?? null;
      },
      async list() {
        return [...sessions.values()];
      },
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
    const app = createSessionRoutes(registry);
    const res = await app.handle(
      new Request("http://localhost/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-na",
          name: "na",
          environment: { VC_IO_VPLAIN: "plain-value" },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("plain-value");
    const body = JSON.parse(text) as {
      environmentApplied: boolean;
      environmentWarning?: string;
      environmentWarningCode?: string;
      environmentWarningShell?: string;
      environmentWarningVariables?: string[];
    };
    expect(body.environmentApplied).toBe(false);
    expect(body.environmentWarning).toContain("cmd.exe or PowerShell");
    expect(body.environmentWarningCode).toBe("UNSUPPORTED_SHELL");
    expect(body.environmentWarningShell).toBe("nu");
    expect(body.environmentWarningVariables).toEqual(["VC_IO_VPLAIN"]);
  });
});
