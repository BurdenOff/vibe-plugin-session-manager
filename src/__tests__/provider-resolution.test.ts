import { describe, expect, it } from "bun:test";

import { createSessionRoutes } from "../routes.js";
import type { SessionProvider } from "../provider.js";
import {
  SessionProviderUnavailableError,
  findRegisteredProvider,
  normalizeProviderHint,
  providerUnavailableError,
  resolveCreateProvider,
} from "../provider-resolution.js";
import type {
  SessionConfig,
  SessionInfo,
  SessionServiceRegistry,
} from "../types.js";

/**
 * BOFF-33914: a create request that names a provider must get that provider,
 * or an answer that says why it cannot. Before, a "Zellij" or "WezTerm"
 * session silently became a tmux session.
 */

function fakeProvider(name: string, created: string[]): SessionProvider {
  const sessions = new Map<string, SessionInfo>();
  const provider: SessionProvider = {
    name,
    async create(config: SessionConfig): Promise<SessionInfo> {
      created.push(name);
      const info: SessionInfo = {
        id: config.id ?? `${name}-1`,
        name: config.name,
        status: "active",
        provider: name,
        createdAt: new Date().toISOString(),
      };
      sessions.set(info.id, info);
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
  return provider;
}

function registryWith(
  names: string[],
  defaultName: string | null,
  created: string[] = [],
): SessionServiceRegistry {
  const providers = new Map(
    names.map((n) => [n, fakeProvider(n, created)] as const),
  );
  return {
    getProvider<T>(_type: string) {
      if (!defaultName) return undefined;
      // The fake providers satisfy SessionProvider, the type the routes ask for.
      return providers.get(defaultName) as unknown as T;
    },
    getProviderByName<T>(_type: string, name: string) {
      return providers.get(name) as unknown as T;
    },
    listProvidersForType() {
      return names.map((n) => ({
        pluginName: n,
        isDefault: n === defaultName,
      }));
    },
  };
}

async function postCreate(
  registry: SessionServiceRegistry,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const app = createSessionRoutes(registry);
  const res = await app.handle(
    new Request("http://localhost/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

describe("normalizeProviderHint", () => {
  it("accepts short and full provider names", () => {
    expect(normalizeProviderHint("zellij")).toBe("session-zellij");
    expect(normalizeProviderHint(" Session-WezTerm ")).toBe("session-wezterm");
    expect(normalizeProviderHint("session-terminal")).toBe("session-terminal");
  });

  it("rejects empty and malformed hints", () => {
    expect(normalizeProviderHint(undefined)).toBeNull();
    expect(normalizeProviderHint("   ")).toBeNull();
    expect(normalizeProviderHint("../evil")).toBeNull();
    expect(normalizeProviderHint("a b")).toBeNull();
  });
});

describe("findRegisteredProvider", () => {
  const registry = registryWith(
    ["session-tmux", "session-zellij"],
    "session-tmux",
  );
  it("matches the exact plugin name, the short name and a legacy substring", () => {
    expect(findRegisteredProvider(registry, "session-zellij")).toBe(
      "session-zellij",
    );
    expect(findRegisteredProvider(registry, "zellij")).toBe("session-zellij");
    expect(findRegisteredProvider(registry, "TMUX")).toBe("session-tmux");
    expect(findRegisteredProvider(registry, "wezterm")).toBeUndefined();
    expect(findRegisteredProvider(registry, "  ")).toBeUndefined();
  });

  it("does not substring-match a hint shorter than three characters", () => {
    expect(findRegisteredProvider(registry, "e")).toBeUndefined();
    expect(findRegisteredProvider(registry, "ze")).toBeUndefined();
    expect(findRegisteredProvider(registry, "zel")).toBe("session-zellij");
  });

  it("refuses a substring that more than one provider contains", () => {
    const both = registryWith(
      ["session-wezterm", "session-terminal"],
      "session-wezterm",
    );
    expect(findRegisteredProvider(both, "term")).toBeUndefined();
    expect(findRegisteredProvider(both, "terminal")).toBe("session-terminal");
    expect(findRegisteredProvider(both, "wez")).toBe("session-wezterm");
  });
});

describe("resolveCreateProvider", () => {
  it("uses the platform default when no provider is named", () => {
    const registry = registryWith(["session-tmux"], "session-tmux");
    const r = resolveCreateProvider(registry, undefined, "linux");
    expect(r.provider.name).toBe("session-tmux");
    expect(r.pluginName).toBe("session-tmux");
    expect(r.fallbackFrom).toBeNull();
  });

  it("uses the named provider when it is registered", () => {
    const registry = registryWith(
      ["session-tmux", "session-zellij"],
      "session-tmux",
    );
    const r = resolveCreateProvider(registry, "session-zellij", "linux");
    expect(r.provider.name).toBe("session-zellij");
    expect(r.fallbackFrom).toBeNull();
  });

  it("falls back to the default for a missing plain Terminal provider and says so", () => {
    const registry = registryWith(["session-tmux"], "session-tmux");
    const r = resolveCreateProvider(registry, "session-terminal", "linux");
    expect(r.provider.name).toBe("session-tmux");
    expect(r.fallbackFrom).toBe("session-terminal");
  });

  it("refuses a missing provider with the install command instead of using tmux", () => {
    const registry = registryWith(["session-tmux"], "session-tmux");
    let caught: unknown;
    try {
      resolveCreateProvider(registry, "session-zellij", "linux");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SessionProviderUnavailableError);
    const err = caught as SessionProviderUnavailableError;
    expect(err.code).toBe("SESSION_PROVIDER_UNAVAILABLE");
    expect(err.requested).toBe("session-zellij");
    expect(err.unsupportedPlatform).toBe(false);
    expect(err.installHint).toBe(
      "vibe plugin install @vibecontrols/vibe-plugin-session-zellij",
    );
    expect(err.message).toContain("Zellij session provider is not installed");
    expect(err.message).toContain("Providers on this agent: tmux.");
  });

  it("says a POSIX-only provider does not run on Windows and names the alternatives", () => {
    const err = providerUnavailableError(
      "session-tmux",
      ["session-wezterm"],
      "win32",
    );
    expect(err.unsupportedPlatform).toBe(true);
    expect(err.installHint).toBeNull();
    expect(err.message).toBe(
      "tmux sessions are not supported on Windows (only on Linux and macOS). On Windows, choose WezTerm or Terminal instead. Providers on this agent: WezTerm.",
    );
  });

  it("does not invent an install command for an unknown provider name", () => {
    const registry = registryWith(
      ["session-tmux", "session-zellij"],
      "session-tmux",
    );
    let caught: unknown;
    try {
      resolveCreateProvider(registry, "tmx", "linux");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SessionProviderUnavailableError);
    const err = caught as SessionProviderUnavailableError;
    expect(err.requested).toBe("session-tmx");
    expect(err.installHint).toBeNull();
    expect(err.unsupportedPlatform).toBe(false);
    expect(err.message).toBe(
      '"tmx" is not a known session provider and no plugin of that name is loaded on this agent. Check the spelling: the VibeControls providers are tmux, zellij, wezterm, terminal. Providers on this agent: tmux, Zellij. "vibe session providers" lists what this agent can use.',
    );
    expect(err.message).not.toContain("vibe plugin install");
  });

  it("still uses a registered third-party provider by its exact name", () => {
    const registry = registryWith(
      ["session-tmux", "session-screen"],
      "session-tmux",
    );
    const r = resolveCreateProvider(registry, "screen", "linux");
    expect(r.pluginName).toBe("session-screen");
    expect(r.fallbackFrom).toBeNull();
  });

  it("rejects a hint that is not a provider name", () => {
    const registry = registryWith(["session-tmux"], "session-tmux");
    expect(() => resolveCreateProvider(registry, "../x", "linux")).toThrow(
      "is not a session provider name",
    );
  });

  it("names the default provider even when no entry is marked default", () => {
    const registry = registryWith(["session-tmux"], "session-tmux");
    const unmarked: SessionServiceRegistry = {
      ...registry,
      listProvidersForType() {
        return [{ pluginName: "session-tmux", isDefault: false }];
      },
    };
    expect(resolveCreateProvider(unmarked, undefined, "linux").pluginName).toBe(
      "session-tmux",
    );
  });

  it("says a listed provider that does not answer is not running, not missing", () => {
    const registry = registryWith(["session-tmux"], "session-tmux");
    const listedOnly: SessionServiceRegistry = {
      ...registry,
      listProvidersForType() {
        return [
          { pluginName: "session-tmux", isDefault: true },
          { pluginName: "session-zellij", isDefault: false },
        ];
      },
    };
    let caught: unknown;
    try {
      resolveCreateProvider(listedOnly, "session-zellij", "linux");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SessionProviderUnavailableError);
    expect((caught as Error).message).toContain(
      "installed but not running on this agent",
    );
  });

  it("explains when no provider is registered at all", () => {
    const registry = registryWith([], null);
    expect(() => resolveCreateProvider(registry, undefined, "linux")).toThrow(
      "No session provider is registered on this agent",
    );
  });
});

describe("POST /create provider choice", () => {
  it("creates the session on the named provider and reports it", async () => {
    const created: string[] = [];
    const registry = registryWith(
      ["session-tmux", "session-zellij"],
      "session-tmux",
      created,
    );
    const { status, json } = await postCreate(registry, {
      sessionId: "s-zellij",
      name: "lp-zellij",
      provider: "session-zellij",
    });
    expect(status).toBe(200);
    expect(created).toEqual(["session-zellij"]);
    expect(json.provider).toBe("session-zellij");
    expect(json.providerFallbackFrom).toBeUndefined();
  });

  it("answers 424 with the next step when the named provider is missing", async () => {
    const created: string[] = [];
    const registry = registryWith(["session-tmux"], "session-tmux", created);
    const { status, json } = await postCreate(registry, {
      sessionId: "s-wez",
      name: "lp-wezterm",
      provider: "session-wezterm",
    });
    expect(status).toBe(424);
    expect(created).toEqual([]);
    expect(json.code).toBe("SESSION_PROVIDER_UNAVAILABLE");
    expect(json.provider).toBe("session-wezterm");
    expect(json.available).toEqual(["session-tmux"]);
    expect(json.installHint).toBe(
      "vibe plugin install @vibecontrols/vibe-plugin-session-wezterm",
    );
    expect(String(json.error)).toContain(
      "WezTerm session provider is not installed",
    );
  });

  it("reports the fallback for a plain Terminal session on an agent without it", async () => {
    const created: string[] = [];
    const registry = registryWith(["session-tmux"], "session-tmux", created);
    const { status, json } = await postCreate(registry, {
      sessionId: "s-term",
      name: "plain",
      provider: "session-terminal",
    });
    expect(status).toBe(200);
    expect(created).toEqual(["session-tmux"]);
    expect(json.provider).toBe("session-tmux");
    expect(json.providerFallbackFrom).toBe("session-terminal");
  });
});
