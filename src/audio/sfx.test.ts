import { describe, expect, it } from "vitest";
import { isSfxEnabled, playSfx, setSfxEnabled, type SfxCue } from "./sfx";

describe("Local Web Audio SFX engine", () => {
  it("defaults to off, safely no-ops every cue in Node, and toggles enabled state", () => {
    const prev = isSfxEnabled();
    expect(prev).toBe(false);
    try {
      setSfxEnabled(true);
      expect(isSfxEnabled()).toBe(true);

      const cues: SfxCue[] = ["hover", "nav", "click", "toggle_on", "toggle_off", "open", "close", "save", "sync", "error"];
      for (const cue of cues) {
        expect(() => playSfx(cue)).not.toThrow();
      }
      expect(() => playSfx("click", "press")).not.toThrow();
      expect(() => playSfx("click", "release")).not.toThrow();

      setSfxEnabled(false);
      expect(isSfxEnabled()).toBe(false);
      expect(() => playSfx("save")).not.toThrow();
    } finally {
      setSfxEnabled(prev);
    }
  });
});
