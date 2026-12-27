# @vibecontrols/vibe-plugin-session-manager

<!-- VIBECONTROLS_OSS_BODY_START -->

> Unified session manager — capability discovery, feature negotiation, and provider routing across tmux, WezTerm, and Zellij.

## Install

```bash
vibe plugin install @vibecontrols/vibe-plugin-session-manager
```

Or install the npm package directly into an existing project that hosts the VibeControls agent:

```bash
bun add @vibecontrols/vibe-plugin-session-manager
# or
npm install @vibecontrols/vibe-plugin-session-manager
```

## How it works

Session **providers** implement the persistent-terminal contract from `@vibecontrols/vibe-plugin-session-manager` (meta). The meta plugin handles capability discovery, feature negotiation and per-session routing.

This is a **meta** plugin — it owns a contract that one or more provider plugins implement. Install at least one matching provider alongside this package.

### Choosing a provider

`POST /sessions/create` takes an optional `provider` (`tmux`, `zellij`,
`wezterm`, `terminal`, or the full plugin name such as `session-zellij`). With
no `provider` the platform default serves the session (tmux on Linux and
macOS, WezTerm on Windows). The answer names the provider that served it in
`provider`.

A named provider is never swapped for another one silently:

- If it is not installed, the answer is `424` with
  `code: "SESSION_PROVIDER_UNAVAILABLE"`, the installed providers in
  `available`, and the install command in `installHint`.
- tmux and Zellij do not run on Windows; asking for them there answers `424`
  with `unsupportedPlatform: true` and suggests WezTerm or Terminal.
- The plain Terminal provider is optional: when it is not installed the
  platform default serves the session and the answer says so in
  `providerFallbackFrom: "session-terminal"`.

`GET /sessions/manager/providers` lists the providers registered on the agent.

### Reading output and scrollback

`GET /sessions/:id/capture` answers `{ output }` with the visible screen.
Add `?lines=N` (1 to 10000) to get the last `N` lines including the
scrollback above the screen: the answer is `{ output, lines, scrollback }`,
where `scrollback` is `true` when the provider read its scrollback buffer
(tmux, WezTerm, Zellij) and `false` when it could only return the screen.
Empty rows below the cursor are not counted. The VibeControls service and the
MCP `sessions_output` tool use this, so output longer than one screen arrives
complete.

### Environment variables

`POST /sessions/create` takes an `environment` map (the vibe's variables).
When variables were sent, the answer carries `environmentApplied`: `true`
when the provider put them into the session's shell, `false` when it could
not, with a short `environmentWarning` that names what to change. When the
provider gives one, the answer also carries a stable `environmentWarningCode`
(for example `UNSUPPORTED_SHELL`, `UNSUPPORTED_VALUES` or `ATTACHED_SESSION`),
`environmentWarningShell` and `environmentWarningVariables` (names only), so
the app can show the message in the user's language. Values are never echoed
in an answer or a log.

### Session recording

A person starts a recording of a running session in the VibeControls app; the
server then calls this plugin, which captures the session's output and sends it
to the server over the agent's bridge connection. Keystrokes are never
recorded.

- `POST /sessions/:id/recording/start` with `{ recordingId, cols?, rows? }`
  starts the capture. A provider that streams its output (`streamOutput`, for
  example tmux through `pipe-pane`) is recorded exactly, colours and full-screen
  programs included; any other provider is recorded from a snapshot of the
  screen once a second.
- `POST /sessions/:id/recording/stop` sends the output still held and stops.
- `GET /sessions/:id/recording` tells whether the session is being recorded.

The capture also ends on its own when the session ends, when a recording
reaches 64 MiB, or when the server cannot be reached for too long. It needs an
agent with the `session.recording` bridge request; an older agent answers
`501` with the advice to run `vibe update`.

## More

- npm: <https://www.npmjs.com/package/@vibecontrols/vibe-plugin-session-manager>
- Source: <https://github.com/BurdenOff/vibe-plugin-session-manager>
- Plugin contract / SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- Plugin catalogue: <https://vibecontrols.com/plugins/session-manager>

<!-- VIBECONTROLS_OSS_BODY_END -->

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
