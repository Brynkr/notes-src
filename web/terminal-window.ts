// terminal.html: one terminal in its own window, popped out of the panel.
// Closing this window hands the terminal back to the panel (the session keeps
// running on the server); "Bring it back here" in the panel closes this one.

import { AppearanceStore } from "./appearance/prefs.ts";
import { ensureXtermCss, TermView } from "./ui/terminal.ts";

let appearance = new AppearanceStore();
appearance.apply();

const id = new URLSearchParams(location.search).get("id");
const root = document.getElementById("term-root")!;

if (!id) {
  root.textContent = "No terminal to show.";
} else {
  const view = new TermView(new URLSearchParams(location.search).get("run") ? { id, label: "Terminal", exited: null, run: true } : { id, label: "Terminal", exited: null });
  view.onDone = () => window.close();
  // The panel took it back.
  view.onMoved = (moved) => moved && window.close();
  void ensureXtermCss().then(async () => {
    root.replaceChildren(view.el);
    await view.connect();
    view.focus();
  });
  document.title = "Terminal · Notes";

  // Follow theme changes made in the main window.
  window.addEventListener("storage", () => {
    appearance = new AppearanceStore();
    appearance.apply();
    view.retheme();
  });
}
