// A stand-in for @codemirror/autocomplete, used only where
// @codemirror/lang-markdown imports it (scripts/build.mjs redirects that one
// import, as it does lang-html to ./htmllite.ts). lang-markdown takes one thing
// from it, the CompletionContext class, to list HTML tags for its own
// completion source. Notes never use that source (their completion is
// overridden with note titles, ./typingaids.ts), but the import alone kept
// the whole package, 36 KB, in the start-up code. The real package now loads
// with ./typingaids.ts, just after start-up.

import type { EditorState } from "@codemirror/state";

export class CompletionContext {
  readonly state: EditorState;
  readonly pos: number;
  readonly explicit: boolean;
  constructor(state: EditorState, pos: number, explicit: boolean) {
    this.state = state;
    this.pos = pos;
    this.explicit = explicit;
  }
}
