import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { closeHashSession, hashSessionField } from "./hash-completion";

describe("CodeMirror Space-Tolerant Modal # Completion StateField", () => {
  it("activates on # after space or BOL, stays open across spaces, and closes on Esc, newline, or deleting #", () => {
    let state = EditorState.create({ doc: "See ", extensions: [hashSessionField] });
    expect(state.field(hashSessionField)).toBeNull();

    // Typing '#' opens session
    state = state.update({ changes: { from: 4, insert: "#" }, selection: { anchor: 5 } }).state;
    expect(state.field(hashSessionField)).toMatchObject({ from: 4, to: 5, query: "" });

    // Typing multi-word query WITH SPACE stays active!
    state = state.update({ changes: { from: 5, insert: "fictional device" }, selection: { anchor: 21 } }).state;
    expect(state.field(hashSessionField)).toMatchObject({ from: 4, to: 21, query: "fictional device" });

    // Explicit Escape effect closes cleanly
    const closed = state.update({ effects: closeHashSession.of(null) }).state;
    expect(closed.field(hashSessionField)).toBeNull();

    // Newline also closes session
    const withNewline = state.update({ changes: { from: 21, insert: "\n" }, selection: { anchor: 22 } }).state;
    expect(withNewline.field(hashSessionField)).toBeNull();

    // Deleting back past '#' closes session
    const deleted = state.update({ changes: { from: 4, to: 21, insert: "" }, selection: { anchor: 4 } }).state;
    expect(deleted.field(hashSessionField)).toBeNull();
  });

  it("does not trigger when typing # inside a word or URL", () => {
    let state = EditorState.create({ doc: "https://example.com/page", extensions: [hashSessionField] });
    state = state.update({ changes: { from: 24, insert: "#" }, selection: { anchor: 25 } }).state;
    expect(state.field(hashSessionField)).toBeNull();
  });
});
