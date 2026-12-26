/**
 * Choosing the session provider for a new session (BOFF-33914).
 *
 * A create request may name the provider it wants (`provider`, e.g.
 * "session-zellij" from the workspace service, or "zellij" from the CLI).
 * Before this module a hint that matched no registered provider silently fell
 * back to the platform default, so a "Zellij" or "WezTerm" session quietly
 * became a tmux session. Now:
 *
 *   - no hint: the platform default provider;
 *   - a hint that matches a registered provider: that provider;
 *   - the plain Terminal provider (`session-terminal`) when it is not
 *     installed: the platform default, reported as a fallback, because a
 *     "Terminal" session is a plain shell and every provider can give one;
 *   - any other hint that matches nothing: a SessionProviderUnavailableError
 *     that names the provider, why it is missing and what to do next.
 */
import type { SessionProvider } from "./provider.js";
import type { SessionServiceRegistry } from "./types.js";

/** Operating systems as `process.platform` reports them. */
type Platform = NodeJS.Platform;

/**
 * Session providers that run only on some operating systems. tmux has no
 * Windows build; zellij's web terminal needs ttyd, which does not work on
 * Windows. Kept here (the session meta owns its providers) so the error can
 * say "not on Windows" instead of "not installed".
 */
const PROVIDER_PLATFORMS: Readonly<Record<string, ReadonlyArray<Platform>>> = {
  "session-tmux": ["linux", "darwin"],
  "session-zellij": ["linux", "darwin"],
};

/** Providers that fall back to the platform default when not installed. */
const FALLBACK_TO_DEFAULT = new Set(["session-terminal"]);

const PLATFORM_LABEL: Readonly<Record<string, string>> = {
  linux: "Linux",
  darwin: "macOS",
  win32: "Windows",
};

/** Human name of a provider plugin ("session-zellij" -> "Zellij"). */
const PROVIDER_LABEL: Readonly<Record<string, string>> = {
  "session-tmux": "tmux",
  "session-zellij": "Zellij",
  "session-wezterm": "WezTerm",
  "session-terminal": "plain Terminal",
};

const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Session providers published by VibeControls as
 * `@vibecontrols/vibe-plugin-<name>`. Only these get an install command in
 * the error: for any other name (a typo such as "tmx", or a third-party
 * provider that is not loaded) a guessed package name would point at a
 * package that does not exist.
 */
const FIRST_PARTY_PROVIDERS: ReadonlySet<string> = new Set(
  Object.keys(PROVIDER_LABEL),
);

export class SessionProviderUnavailableError extends Error {
  readonly code = "SESSION_PROVIDER_UNAVAILABLE";
  constructor(
    message: string,
    /** The provider plugin that was asked for, e.g. "session-zellij". */
    readonly requested: string,
    /** Session providers registered on this agent. */
    readonly available: string[],
    /** One-line next step, e.g. the install command; null when none applies. */
    readonly installHint: string | null,
    /** True when the provider cannot run on this operating system at all. */
    readonly unsupportedPlatform: boolean,
  ) {
    super(message);
    this.name = "SessionProviderUnavailableError";
  }
}

export interface ProviderResolution {
  provider: SessionProvider;
  /** Plugin name of the provider that serves the session, when known. */
  pluginName: string;
  /** The provider that was asked for but is not installed, when the default stood in. */
  fallbackFrom: string | null;
}

/**
 * Normalise a provider hint to a plugin name: "zellij" and "session-zellij"
 * both become "session-zellij". Returns null for an empty or malformed hint.
 */
export function normalizeProviderHint(hint: string | undefined): string | null {
  const value = hint?.trim().toLowerCase();
  if (!value) return null;
  const pluginName = value.startsWith("session-") ? value : `session-${value}`;
  return PROVIDER_NAME_RE.test(pluginName) ? pluginName : null;
}

function registeredNames(registry: SessionServiceRegistry): string[] {
  return registry.listProvidersForType("session").map((p) => p.pluginName);
}

/**
 * Plugin name of the default provider: the entry marked default, else the
 * registered entry that resolves to the same provider object, else the
 * provider's own name, so a create answer always names its provider.
 */
function defaultPluginName(
  registry: SessionServiceRegistry,
  provider: SessionProvider,
): string {
  const entries = registry.listProvidersForType("session");
  const marked = entries.find((p) => p.isDefault)?.pluginName;
  if (marked) return marked;
  const same = entries.find(
    (p) =>
      registry.getProviderByName<SessionProvider>("session", p.pluginName) ===
      provider,
  )?.pluginName;
  return same ?? provider.name;
}

/** Shortest hint the legacy substring match accepts ("tmux" is 4). */
const MIN_SUBSTRING_HINT = 3;

/**
 * Match a hint against the registered providers: exact plugin name first,
 * then the normalized short name, then a registered provider whose name
 * contains the hint (so a legacy hint such as "tmux" still finds
 * "session-tmux"). The substring match only counts when exactly one provider
 * contains the hint, so the answer never depends on registration order
 * ("term" matches both session-wezterm and session-terminal: no match).
 */
export function findRegisteredProvider(
  registry: SessionServiceRegistry,
  hint: string,
): string | undefined {
  const want = hint.trim().toLowerCase();
  if (!want) return undefined;
  const names = registeredNames(registry);
  const normalized = normalizeProviderHint(want);
  return (
    names.find((n) => n.toLowerCase() === want) ??
    (normalized
      ? names.find((n) => n.toLowerCase() === normalized)
      : undefined) ??
    (want.length >= MIN_SUBSTRING_HINT
      ? uniqueSubstringMatch(names, want)
      : undefined)
  );
}

function uniqueSubstringMatch(
  names: readonly string[],
  want: string,
): string | undefined {
  const matches = names.filter((n) => n.toLowerCase().includes(want));
  return matches.length === 1 ? matches[0] : undefined;
}

function label(pluginName: string): string {
  return PROVIDER_LABEL[pluginName] ?? pluginName;
}

function platformList(platforms: ReadonlyArray<Platform>): string {
  return platforms.map((p) => PLATFORM_LABEL[p] ?? p).join(" and ");
}

/** The error for a provider that is asked for but not registered. */
export function providerUnavailableError(
  requested: string,
  available: string[],
  platform: Platform = process.platform,
): SessionProviderUnavailableError {
  const name = label(requested);
  const choices =
    available.length > 0
      ? ` Providers on this agent: ${available.map(label).join(", ")}.`
      : "";
  const platforms = PROVIDER_PLATFORMS[requested];
  if (platforms && !platforms.includes(platform)) {
    const alternative =
      platform === "win32"
        ? " On Windows, choose WezTerm or Terminal instead."
        : "";
    return new SessionProviderUnavailableError(
      `${name} sessions are not supported on ${PLATFORM_LABEL[platform] ?? platform} (only on ${platformList(platforms)}).${alternative}${choices}`,
      requested,
      available,
      null,
      true,
    );
  }
  if (!FIRST_PARTY_PROVIDERS.has(requested)) {
    const known = [...FIRST_PARTY_PROVIDERS]
      .map((p) => p.replace(/^session-/, ""))
      .join(", ");
    return new SessionProviderUnavailableError(
      `"${requested.replace(/^session-/, "")}" is not a known session provider and no plugin of that name is loaded on this agent. Check the spelling: the VibeControls providers are ${known}.${choices} "vibe session providers" lists what this agent can use.`,
      requested,
      available,
      null,
      false,
    );
  }
  const packageName = `@vibecontrols/vibe-plugin-${requested}`;
  const installHint = `vibe plugin install ${packageName}`;
  return new SessionProviderUnavailableError(
    `The ${name} session provider is not installed on this agent. Install it with "${installHint}" (or from the agent's Plugins tab in the web app), then start the session again.${choices}`,
    requested,
    available,
    installHint,
    false,
  );
}

/**
 * Resolve the provider for a create request. See the module comment for the
 * rules. Throws SessionProviderUnavailableError for a provider that is asked
 * for and cannot be used, and a plain Error when no provider is registered.
 */
export function resolveCreateProvider(
  registry: SessionServiceRegistry,
  hint: string | undefined,
  platform: Platform = process.platform,
): ProviderResolution {
  const useDefault = (fallbackFrom: string | null): ProviderResolution => {
    const provider = registry.getProvider<SessionProvider>("session");
    if (!provider) {
      throw new Error(
        "No session provider is registered on this agent. Run `vibe plugin list` to check that the session providers loaded, or reinstall the agent.",
      );
    }
    return {
      provider,
      pluginName: defaultPluginName(registry, provider),
      fallbackFrom,
    };
  };

  const trimmed = hint?.trim();
  if (!trimmed) return useDefault(null);

  const match = findRegisteredProvider(registry, trimmed);
  if (match) {
    const provider = registry.getProviderByName<SessionProvider>(
      "session",
      match,
    );
    if (provider) return { provider, pluginName: match, fallbackFrom: null };
    // Listed but not resolvable: the plugin is being reloaded or failed to
    // start. Say so instead of reporting it as not installed.
    throw new SessionProviderUnavailableError(
      `The ${label(match)} session provider is installed but not running on this agent. Restart the agent with "vibe restart" and start the session again; if it still fails, "vibe plugin list" shows why the plugin did not start.`,
      match,
      registeredNames(registry),
      null,
      false,
    );
  }

  const requested = normalizeProviderHint(trimmed);
  if (!requested) {
    throw new SessionProviderUnavailableError(
      `"${trimmed.slice(0, 64)}" is not a session provider name. Use one of: tmux, zellij, wezterm, terminal.`,
      trimmed.slice(0, 64),
      registeredNames(registry),
      null,
      false,
    );
  }
  if (FALLBACK_TO_DEFAULT.has(requested)) return useDefault(requested);
  throw providerUnavailableError(
    requested,
    registeredNames(registry),
    platform,
  );
}
