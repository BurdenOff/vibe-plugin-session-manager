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

import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";

import { resolveSafePath } from "@vibecontrols/plugin-sdk/host/fs-safety";

/** The `code` of every create answer that refuses the start folder. */
export const START_DIRECTORY_REFUSED = "START_DIRECTORY_REFUSED";

/** Why the start folder was refused; stable values for callers. */
export type StartDirectoryRefusalReason =
  "not_found" | "access_denied" | "invalid" | "not_a_directory";

/** Message used when the path exists but is not a folder. */
export const NOT_A_DIRECTORY_MESSAGE = "Path is not a directory";

/** Message used when the folder exists but this agent may not enter it. */
export const NOT_ENTERABLE_MESSAGE =
  "Access denied: the agent cannot open this folder";

/** Message used when the folder could not be read for another reason. */
const UNREADABLE_MESSAGE = "Could not read the start folder";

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
 *
 * A file-safety message raised by the provider itself only counts as a
 * start-folder problem when the request named a start folder: without one, a
 * provider's "Access denied" is about something else (a socket or a binary)
 * and stays a 500.
 */
export function startDirectoryRefusal(
  err: unknown,
  startDirectoryRequested: boolean,
): StartDirectoryRefusalBody | null {
  if (err instanceof StartDirectoryError) {
    return refusalBody(err.message, err.reason);
  }
  if (!startDirectoryRequested) return null;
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
 * {@link StartDirectoryError} when it cannot be used. An unexpected failure
 * of the safety check is passed on unchanged; an unexpected file-system
 * failure on the resolved folder becomes a plain error without the path (see
 * {@link fileSystemRefusal}). Both keep their HTTP 500.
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
    throw fileSystemRefusal(err);
  });
  if (!info.isDirectory()) {
    throw new StartDirectoryError(NOT_A_DIRECTORY_MESSAGE, "not_a_directory");
  }
  // The shell must be able to enter the folder. On Windows X_OK is checked as
  // plain existence, so only POSIX permissions are enforced here.
  await access(realPath, constants.X_OK).catch((err: unknown) => {
    throw fileSystemRefusal(err);
  });
  return realPath;
}

/**
 * Maps a file-system error met while looking at an already resolved start
 * folder. A folder removed in the meantime is "not found", one this agent may
 * not enter is "access denied"; any other failure becomes a plain error
 * (HTTP 500) whose message does not repeat the path.
 */
export function fileSystemRefusal(err: unknown): Error {
  const code = err instanceof Error && "code" in err ? err.code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new StartDirectoryError("Path not found", "not_found");
  }
  if (code === "EACCES" || code === "EPERM") {
    return new StartDirectoryError(NOT_ENTERABLE_MESSAGE, "access_denied");
  }
  return new Error(UNREADABLE_MESSAGE, { cause: err });
}
