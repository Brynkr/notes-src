// Finding text in a PDF, apart from pdf.js and the DOM so it can be unit-tested
// (tests/web/pdffind.test.ts). A page's text arrives as the items pdf.js draws
// (a word, a run, a line); a match is reported as item and character positions,
// which the page view turns into rectangles from the text layer's own spans.

export interface PageText {
  /** Each text item's string, in the order the text layer draws them. */
  items: string[];
  /** True where a line ends after the item. */
  eol: boolean[];
}

export interface TextSpot {
  item: number;
  offset: number;
}

export interface PageMatch {
  from: TextSpot;
  /** One past the last character. */
  to: TextSpot;
}

/** The page as one string, a line end counting as a space, with where each item starts in it. */
export function joinPage(p: PageText): { text: string; starts: number[] } {
  const starts: number[] = [];
  let text = "";
  for (let i = 0; i < p.items.length; i++) {
    starts.push(text.length);
    text += p.items[i];
    // Words either side of a line end are separate words, unless the text already says so.
    if (p.eol[i] && text.length && !/\s$/.test(text)) text += " ";
  }
  return { text, starts };
}

/** A query as typed: runs of spaces count once, and the ends don't count. */
export function cleanQuery(q: string): string {
  return q.replace(/\s+/g, " ").trim();
}

/** Every place the query is on the page, in reading order. Case is ignored unless asked for. */
export function findInPage(p: PageText, query: string, matchCase: boolean): PageMatch[] {
  const q = cleanQuery(query);
  if (!q) return [];
  const { text, starts } = joinPage(p);
  const found: number[] = [];
  if (matchCase) {
    for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) found.push(at);
  } else {
    const lowQ = q.toLowerCase();
    const low = text.toLowerCase();
    if (low.length === text.length && lowQ.length === q.length) {
      for (let at = low.indexOf(lowQ); at >= 0; at = low.indexOf(lowQ, at + q.length)) found.push(at);
    } else {
      // A letter whose lower case is longer (İ): compare slice by slice so positions stay the text's own.
      for (let at = 0; at + q.length <= text.length; at++) {
        if (text.slice(at, at + q.length).toLowerCase() === lowQ) {
          found.push(at);
          at += q.length - 1;
        }
      }
    }
  }
  const spot = (at: number, end: boolean): TextSpot => {
    // The last item starting at or before `at`; an end exactly on an item's start belongs to the item before.
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] < at || (!end && starts[mid] === at)) lo = mid;
      else hi = mid - 1;
    }
    return { item: lo, offset: Math.min(at - starts[lo], p.items[lo].length) };
  };
  return found.map((at) => ({ from: spot(at, false), to: spot(at + q.length, true) }));
}
