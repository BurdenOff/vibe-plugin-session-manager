/**
 * Mouse-mode toggle answer (BOFF-33911).
 *
 * Session providers that track mouse mode (tmux) return the state they
 * applied from `toggleMouse`; others return nothing. The route passes a
 * reported state on as `mouseEnabled`, so `vibe session toggle-mouse` and the
 * web app can say whether mouse mode is now on or off, and leaves the field
 * out when the provider does not know.
 */
export interface ToggleMouseResponse {
  success: true;
  mouseEnabled?: boolean;
}

export function toggleMouseResponse(
  state: boolean | undefined | void,
): ToggleMouseResponse {
  return typeof state === "boolean"
    ? { success: true, mouseEnabled: state }
    : { success: true };
}
