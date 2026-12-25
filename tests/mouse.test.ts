import { describe, expect, it } from "bun:test";

import { toggleMouseResponse } from "../src/mouse.js";

describe("BOFF-33911: toggle-mouse answer", () => {
  it("reports the state the provider applied", () => {
    expect(toggleMouseResponse(true)).toEqual({
      success: true,
      mouseEnabled: true,
    });
    expect(toggleMouseResponse(false)).toEqual({
      success: true,
      mouseEnabled: false,
    });
  });

  it("leaves the state out when the provider does not report one", () => {
    expect(toggleMouseResponse(undefined)).toEqual({ success: true });
    expect("mouseEnabled" in toggleMouseResponse(undefined)).toBe(false);
  });
});
