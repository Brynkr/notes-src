// Dictation's words often arrive after the note has moved on (a slow computer
// trails behind the speaker): where they belong in it, and how far behind they
// are, in words. Pure, so it can be tested without a page.

/** Where the next words go: the text just before that place, and where it was. */
export interface DictationPlace {
  before: string;
  pos: number;
}

const KEEP = 80;
/** Less than this of the remembered text is too little to recognise a place by. */
const LEAST = 12;

export function placeAt(doc: string, pos: number): DictationPlace {
  return { before: doc.slice(Math.max(0, pos - KEEP), pos), pos };
}

/**
 * The place again in a note that may have changed since: after the remembered text (the copy
 * nearest where it was; its last part, when what's before that was edited), else the note's end.
 */
export function findPlace(doc: string, place: DictationPlace): number {
  const { before, pos } = place;
  if (doc.slice(Math.max(0, pos - before.length), pos) === before && pos <= doc.length) return pos;
  for (let tail = before; tail.length >= Math.min(LEAST, before.length) && tail; tail = tail.slice(Math.ceil(tail.length / 2))) {
    let best = -1;
    for (let i = doc.indexOf(tail); i >= 0; i = doc.indexOf(tail, i + 1)) {
      const end = i + tail.length;
      if (best < 0 || Math.abs(end - pos) < Math.abs(best - pos)) best = end;
    }
    if (best >= 0) return best;
  }
  return doc.length;
}

/** "40 s", "3 min", "1 h 5 min": a length of speech, roughly. */
export function roughly(sec: number): string {
  if (sec < 60) return `${Math.max(1, Math.round(sec))} s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}
