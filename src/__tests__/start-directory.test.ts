import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createSessionRoutes } from "../routes.js";
import type { SessionProvider } from "../provider.js";
import {
  NOT_A_DIRECTORY_MESSAGE,
  NOT_ENTERABLE_MESSAGE,
  START_DIRECTORY_REFUSED,
  StartDirectoryError,
  fileSystemRefusal,
  resolveStartDirectory,
  startDirectoryRefusal,
  startDirectoryRefusalReason,
} from "../start-directory.js";
import type {
  SessionConfig,
  SessionInfo,
  SessionServiceRegistry,
} from "../types.js";

/**
 * BOFF-37074: every start-folder problem answers HTTP 400 with the stable
 * code START_DIRECTORY_REFUSED; every other failure answers 500.
 */

let base = "";
let folder = "";
let file = "";
let link = "";
const savedRoots = process.env.VIBECONTROLS_ALLOWED_ROOTS;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "sm-start-dir-")));
  folder = path.join(base, "project a");
  file = path.join(base, "notes.txt");
  link = path.join(base, "link");
  await mkdir(folder);
  await writeFile(file, "x");
  process.env.VIBECONTROLS_ALLOWED_ROOTS = base;
});

afterAll(async () => {
  if (savedRoots === undefined) delete process.env.VIBECONTROLS_ALLOWED_ROOTS;
  else process.env.VIBECONTROLS_ALLOWED_ROOTS = savedRoots;
  await rm(base, { recursive: true, force: true });
});

function harness(createError?: Error) {
  const received: SessionConfig[] = [];
  const provider: SessionProvider = {
    name: "session-mock",
    async create(config: SessionConfig): Promise<SessionInfo> {
      received.push(config);
      if (createError) throw createError;
      return {
        id: config.id ?? "sess-1",
        name: config.name,
        status: "active",
        provider: "session-mock",
        createdAt: new Date().toISOString(),
      };
    },
    async list() {
      return [];
    },
    async get() {
      return null;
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
      return { ok: true, sessions: 0, terminals: 0 };
    },
  };
  // The registry is generic over the service type; this test registers only
  // the session provider, so both lookups return it.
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
  return { app: createSessionRoutes(registry), received };
}

async function create(
  app: ReturnType<typeof createSessionRoutes>,
  body: Record<string, unknown>,
) {
  const res = await app.handle(
    new Request("http://localhost/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "sess-dir", name: "dir", ...body }),
    }),
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe("POST /create start folder (BOFF-37074)", () => {
  it("starts in an existing folder, also one with spaces", async () => {
    const { app, received } = harness();
    const res = await create(app, { startDirectory: folder });
    expect(res.status).toBe(200);
    expect(received[0]?.workingDirectory).toBe(folder);
  });

  it("accepts cwd as the older name of startDirectory", async () => {
    const { app, received } = harness();
    const res = await create(app, { cwd: folder });
    expect(res.status).toBe(200);
    expect(received[0]?.workingDirectory).toBe(folder);
  });

  it("starts in the provider default when no folder is given", async () => {
    const { app, received } = harness();
    const res = await create(app, {});
    expect(res.status).toBe(200);
    expect(received[0]?.workingDirectory).toBeUndefined();
  });

  it("refuses a missing folder with 400, the code and the old details text", async () => {
    const { app, received } = harness();
    const res = await create(app, {
      startDirectory: path.join(base, "does-not-exist"),
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "Failed to create session",
      details: "Path not found",
      code: START_DIRECTORY_REFUSED,
      reason: "not_found",
    });
    expect(received).toHaveLength(0);
  });

  it("refuses a missing folder outside the allowed roots as not found", async () => {
    const { app } = harness();
    const res = await create(app, { startDirectory: "/no/such/folder/here" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(START_DIRECTORY_REFUSED);
    expect(res.body.reason).toBe("not_found");
  });

  it("refuses an existing folder outside the allowed roots with access_denied", async () => {
    const { app, received } = harness();
    const res = await create(app, { startDirectory: path.dirname(base) });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(START_DIRECTORY_REFUSED);
    expect(res.body.reason).toBe("access_denied");
    expect(String(res.body.details)).toMatch(/^Access denied/);
    expect(received).toHaveLength(0);
  });

  // Creating a symbolic link needs extra rights on Windows.
  it.skipIf(process.platform === "win32")(
    "refuses a symbolic link as the start folder with access_denied",
    async () => {
      await symlink(folder, link);
      const { app } = harness();
      const res = await create(app, { startDirectory: link });
      expect(res.status).toBe(400);
      expect(res.body.reason).toBe("access_denied");
    },
  );

  // Windows has no POSIX search bit, and root may enter any folder.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a folder the agent may not enter with access_denied",
    async () => {
      const locked = path.join(base, "locked");
      await mkdir(locked);
      await chmod(locked, 0o000);
      try {
        const { app, received } = harness();
        const res = await create(app, { startDirectory: locked });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          code: START_DIRECTORY_REFUSED,
          reason: "access_denied",
        });
        expect(received).toHaveLength(0);
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );

  it("refuses a file as the start folder with not_a_directory", async () => {
    const { app, received } = harness();
    const res = await create(app, { startDirectory: file });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: START_DIRECTORY_REFUSED,
      reason: "not_a_directory",
      details: "Path is not a directory",
    });
    expect(received).toHaveLength(0);
  });

  it("refuses a path with a NUL byte with invalid", async () => {
    const { app } = harness();
    const res = await create(app, { startDirectory: `${folder}\0x` });
    expect(res.status).toBe(400);
    expect(res.body.reason).toBe("invalid");
  });

  it("answers 400 for a folder error the provider raises, in any letter case", async () => {
    for (const message of [
      "PATH NOT FOUND",
      "path not found",
      "Access denied: path is outside allowed directories",
      "access DENIED: symbolic links are not allowed",
    ]) {
      const { app } = harness(new Error(message));
      const res = await create(app, { startDirectory: folder });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(START_DIRECTORY_REFUSED);
      expect(res.body.details).toBe(message);
    }
  });

  it("keeps 500 for a provider's file-safety message when no folder was asked for", async () => {
    for (const message of ["Access denied", "Invalid path: /run/x.sock"]) {
      const { app } = harness(new Error(message));
      const res = await create(app, {});
      expect(res.status).toBe(500);
      expect(res.body.code).toBeUndefined();
    }
  });

  it("keeps 500 for failures that only mention a path", async () => {
    for (const message of [
      "Executable not found in PATH: wezterm-mux-server",
      "Invalid zellij binary path",
      "the recording file path cannot be passed to tmux safely",
      "tmux: command not found",
      "Failed to create session",
    ]) {
      const { app } = harness(new Error(message));
      const res = await create(app, { startDirectory: folder });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: "Failed to create session",
        details: message,
      });
    }
  });
});

describe("start-directory helpers (BOFF-37074)", () => {
  it("classifies file-safety messages without regard to case", () => {
    expect(startDirectoryRefusalReason("Path not found")).toBe("not_found");
    expect(startDirectoryRefusalReason("  path parent does not exist")).toBe(
      "not_found",
    );
    expect(startDirectoryRefusalReason("INVALID PATH")).toBe("invalid");
    expect(startDirectoryRefusalReason("Path is not a directory")).toBe(
      "not_a_directory",
    );
    expect(startDirectoryRefusalReason("Access Denied: x")).toBe(
      "access_denied",
    );
    expect(startDirectoryRefusalReason("Pathological failure")).toBeNull();
    expect(startDirectoryRefusalReason("no such path")).toBeNull();
  });

  it("builds a refusal body from a StartDirectoryError or a plain value", () => {
    expect(
      startDirectoryRefusal(
        new StartDirectoryError("Path not found", "not_found"),
        false,
      ),
    ).toEqual({
      error: "Failed to create session",
      details: "Path not found",
      code: START_DIRECTORY_REFUSED,
      reason: "not_found",
    });
    expect(startDirectoryRefusal("invalid path", true)?.reason).toBe("invalid");
    expect(startDirectoryRefusal("invalid path", false)).toBeNull();
    expect(startDirectoryRefusal(new Error("boom"), true)).toBeNull();
  });

  it("resolves an existing folder to its real path", async () => {
    expect(await resolveStartDirectory(folder)).toBe(folder);
  });

  it("throws StartDirectoryError for a missing folder", async () => {
    const err = await resolveStartDirectory(path.join(base, "gone")).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StartDirectoryError);
    expect(err instanceof StartDirectoryError ? err.reason : null).toBe(
      "not_found",
    );
  });

  // wspace-vibecontrols-svc falls back to the agent's default folder only for
  // a 400 whose details match this pattern (isStartDirectoryRefusal); every
  // refusal message must keep matching it.
  it("keeps every refusal message readable for the service's fallback", () => {
    const serviceFallbackPattern = /\bpath\b|access denied/i;
    for (const details of [
      "Path not found",
      "Path parent does not exist",
      "Invalid path",
      "Access denied: path is outside allowed directories",
      "Access denied: symbolic links are not allowed",
      NOT_A_DIRECTORY_MESSAGE,
      NOT_ENTERABLE_MESSAGE,
    ]) {
      expect(startDirectoryRefusalReason(details)).not.toBeNull();
      expect(serviceFallbackPattern.test(details)).toBe(true);
    }
  });

  it("maps file-system errors on the resolved folder without leaking the path", () => {
    const withCode = (code: string) =>
      Object.assign(new Error(`${code}: failure at ${folder}`), { code });
    const gone = fileSystemRefusal(withCode("ENOENT"));
    expect(gone).toBeInstanceOf(StartDirectoryError);
    expect(gone.message).toBe("Path not found");
    const denied = fileSystemRefusal(withCode("EACCES"));
    expect(denied instanceof StartDirectoryError ? denied.reason : null).toBe(
      "access_denied",
    );
    for (const code of ["EIO", "ELOOP"]) {
      const other = fileSystemRefusal(withCode(code));
      expect(other).not.toBeInstanceOf(StartDirectoryError);
      expect(other.message).not.toContain(folder);
      expect(startDirectoryRefusal(other, true)).toBeNull();
    }
  });
});
