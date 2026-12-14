import { describe, expect, it } from "vitest";
import { isSfxEnabled, playResizeSfx, playSfx, setSfxEnabled, type SfxCue } from "./sfx";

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
      expect(() => playResizeSfx({ kind: "grab" })).not.toThrow();
      expect(() => playResizeSfx({ kind: "tick", speedNorm: 0.5, dir: 1, pctNorm: 0.56 })).not.toThrow();
      expect(() => playResizeSfx({ kind: "home" })).not.toThrow();
      expect(() => playResizeSfx({ kind: "edge", edge: "top", intensity: 0.9 })).not.toThrow();
      expect(() => playResizeSfx({ kind: "release" })).not.toThrow();

      setSfxEnabled(false);
      expect(isSfxEnabled()).toBe(false);
      expect(() => playSfx("save")).not.toThrow();
    } finally {
      setSfxEnabled(prev);
    }
  });
});
