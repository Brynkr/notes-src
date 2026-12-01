// A small stand-in for @codemirror/lang-html, used only where
// @codemirror/lang-markdown imports it (scripts/build.mjs redirects that one
// import). lang-markdown needs an HTML language for raw HTML inside notes; the
// real one brings the HTML, CSS and JavaScript parsers (about 165 KB) into the
// start-up code. This colours tags, attributes, strings and comments, which is
// all raw HTML in a note needs. Code fences (```html, ```js) still get the full
// parsers, loaded on demand (web/editor/lazylang.ts).

import { LanguageSupport, StreamLanguage } from "@codemirror/language";

interface State {
  inTag: boolean;
  inComment: boolean;
}

const htmlLite = StreamLanguage.define<State>({
  name: "html",
  startState: () => ({ inTag: false, inComment: false }),
  copyState: (s) => ({ ...s }),
  token(stream, st) {
    if (st.inComment) {
      while (!stream.eol()) {
        if (stream.match("-->")) {
          st.inComment = false;
          break;
        }
        stream.next();
      }
      return "comment";
    }
    if (!st.inTag) {
      if (stream.match("<!--")) {
        st.inComment = true;
        return "comment";
      }
      if (stream.match(/^<\/?[A-Za-z][\w:.-]*/)) {
        st.inTag = true;
        return "tagName";
      }
      stream.next();
      while (!stream.eol() && stream.peek() !== "<") stream.next();
      return null;
    }
    if (stream.eatSpace()) return null;
    if (stream.match(/^\/?>/)) {
      st.inTag = false;
      return "tagName";
    }
    if (stream.match(/^"[^"]*"?/) || stream.match(/^'[^']*'?/)) return "string";
    if (stream.match(/^[^\s=>/"']+/)) return "attributeName";
    stream.next();
    return null;
  },
});

export function html(_config?: unknown): LanguageSupport {
  return new LanguageSupport(htmlLite);
}

/** Tag-name completion after "<" in notes: not offered (it needed the full HTML schema). */
export function htmlCompletionSource(): null {
  return null;
}
