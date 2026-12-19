// Where IDE mode's Comprehensive level (web/idepro.ts, loaded on demand) plugs
// in. Until it has loaded, and whenever it is off (notes mode, the Basic level,
// performance mode), its commands do nothing and their keys pass through.

import type { EditorView } from "@codemirror/view";

export const proHooks: { run: ((command: string, view: EditorView | null) => boolean) | null } = { run: null };

/** A key-table command that runs one of Comprehensive's commands, if it is on. */
export const runPro = (command: string) => (view?: unknown): boolean => proHooks.run?.(command, (view as EditorView | undefined) ?? null) ?? false;
