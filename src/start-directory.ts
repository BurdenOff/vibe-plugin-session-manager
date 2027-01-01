/**
 * Start folder of a new session (BOFF-37074).
 *
 * A session may name the folder its shell starts in. When that folder cannot
 * be used (it does not exist on this machine, it is outside the folders the
 * agent may open, the path is malformed, or it is a file), the create request
 * is refused with HTTP 400 and the stable code {@link START_DIRECTORY_REFUSED},
 * so a caller can tell a folder problem from any other failure without
 * reading the message text. The message itself stays in `details` as before,
 * for callers that still read it.
 */

import { stat } from "node:fs/promises";

import { resolveSafePath } from "@vibecontrols/plugin-sdk/host/fs-safety";

/** The `code` of every create answer that refuses the start folder. */
export const START_DIRECTORY_REFUSED = "START_DIRECTORY_REFUSED";

/** Why the start folder was refused; stable values for callers. */
export type StartDirectoryRefusalReason =
  "not_found" | "access_denied" | "invalid" | "not_a_directory";

/** Message used when the path exists but is not a folder. */
export const NOT_A_DIRECTORY_MESSAGE = "Path is not a directory";

/**
 * The file-safety messages that describe a start-folder problem, matched
 * without regard to letter case. They are anchored at the start of the
 * message so an unrelated failure that merely mentions a path (for example
 * "Executable not found in PATH" or "Invalid zellij binary path") is not
 * mistaken for one.
 */
const REFUSAL_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  reason: StartDirectoryRefusalReason;
}> = [
  { pattern: /^path not found\b/i, reason: "not_found" },
  { pattern: /^path parent does not exist\b/i, reason: "not_found" },
  { pattern: /^path is not a directory\b/i, reason: "not_a_directory" },
  { pattern: /^invalid path\b/i, reason: "invalid" },
  { pattern: /^access denied\b/i, reason: "access_denied" },
];

/**
 * The refusal reason for a file-safety error message, or null when the
 * message does not describe a start-folder problem.
 */
export function startDirectoryRefusalReason(
  message: string,
): StartDirectoryRefusalReason | null {
  const trimmed = message.trim();
  for (const { pattern, reason } of REFUSAL_PATTERNS) {
    if (pattern.test(trimmed)) return reason;
  }
  return null;
}

/** A start folder that cannot be used; answered with HTTP 400. */
export class StartDirectoryError extends Error {
  readonly code = START_DIRECTORY_REFUSED;

  constructor(
    message: string,
    readonly reason: StartDirectoryRefusalReason,
  ) {
    super(message);
    this.name = "StartDirectoryError";
  }
}

/** The body of a create answer that refuses the start folder. */
export interface StartDirectoryRefusalBody {
  error: string;
  details: string;
  code: typeof START_DIRECTORY_REFUSED;
  reason: StartDirectoryRefusalReason;
}

/**
 * The HTTP 400 body for a failed create, when the failure is a start-folder
 * problem; null for any other failure, which keeps its own status.
 */
export function startDirectoryRefusal(
  err: unknown,
): StartDirectoryRefusalBody | null {
  if (err instanceof StartDirectoryError) {
    return refusalBody(err.message, err.reason);
  }
  const message = err instanceof Error ? err.message : String(err);
  const reason = startDirectoryRefusalReason(message);
  return reason ? refusalBody(message, reason) : null;
}

function refusalBody(
  details: string,
  reason: StartDirectoryRefusalReason,
): StartDirectoryRefusalBody {
  return {
    error: "Failed to create session",
    details,
    code: START_DIRECTORY_REFUSED,
    reason,
  };
}

/**
 * Resolves a requested start folder to its real path, or throws a
 * {@link StartDirectoryError} when it cannot be used. Errors that are not
 * about the folder (an unexpected file-system failure) are passed on
 * unchanged, so they keep their HTTP 500.
 */
export async function resolveStartDirectory(input: string): Promise<string> {
  let realPath: string;
  try {
    realPath = (await resolveSafePath(input, { mustExist: true })).realPath;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = startDirectoryRefusalReason(message);
    if (reason) throw new StartDirectoryError(message, reason);
    throw err;
  }

  const info = await stat(realPath).catch((err: unknown) => {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    // Removed between the safety check and this look: still "not found".
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new StartDirectoryError("Path not found", "not_found");
    }
    throw err;
  });
  if (!info.isDirectory()) {
    throw new StartDirectoryError(NOT_A_DIRECTORY_MESSAGE, "not_a_directory");
  }
  return realPath;
}
