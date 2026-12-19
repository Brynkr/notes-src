// What web/main.ts needs from a viewer mode (the image viewer, the PDF viewer).
// Types only: importing this pulls no code into the start-up bundle.

export interface ViewerMode {
  /** The main part of the window, in place of the panes. */
  readonly el: HTMLElement;
  /** The sidebar's content: folders, bookmarks. */
  readonly side: HTMLElement;
  /** The top bar's content, in place of "Go to note…": where you are, and the mode's buttons. */
  readonly bar: HTMLElement;
  /** The mode is on screen: load what it shows, take the keyboard. */
  activate(): void;
  /** Another mode is on screen: stop timers, leave full screen. */
  deactivate(): void;
  /** Back (-1) or forward (1), from the mouse's side buttons: the folder or the place in the document before. */
  history(step: 1 | -1): void;
  /** A key pressed while the mode shows; true when the mode used it. */
  key(e: KeyboardEvent): boolean;
}
