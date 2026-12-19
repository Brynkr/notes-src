// What the window is showing: the editor (notes, or IDE mode), the image
// viewer or the PDF viewer. Per device, like IDE mode and the layout.

export type View = "editor" | "images" | "pdf";

const KEY = "notes-app:view:v1";

type Listener = (view: View) => void;

function isView(x: unknown): x is View {
  return x === "editor" || x === "images" || x === "pdf";
}

export class ViewStore {
  private current: View = "editor";
  private readonly listeners: Listener[] = [];

  constructor() {
    try {
      const saved = localStorage.getItem(KEY);
      if (isView(saved)) this.current = saved;
    } catch {
      /* storage blocked: the editor */
    }
  }

  get value(): View {
    return this.current;
  }

  set(view: View): void {
    if (view === this.current) return;
    this.current = view;
    try {
      localStorage.setItem(KEY, view);
    } catch {
      /* not remembered, still switched */
    }
    for (const fn of this.listeners) fn(view);
  }

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }
}
