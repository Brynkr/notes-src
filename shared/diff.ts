// Line diff for the history view.

export type Op = { kind: "same" | "add" | "del"; line: string };

/** Changes that turn `from` into `to`, by lines (LCS). Falls back to whole-text replace when huge. */
export function lineDiff(from: string, to: string): Op[] {
  const a = from.split("\n");
  const b = to.split("\n");
  // Trim common head/tail so the table stays small for typical edits.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: Op[] = a.slice(0, start).map((line) => ({ kind: "same", line }));
  if (midA.length * midB.length > 4_000_000) {
    ops.push(...midA.map((line) => ({ kind: "del" as const, line })), ...midB.map((line) => ({ kind: "add" as const, line })));
  } else {
    const n = midA.length;
    const m = midB.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i][j] = midA[i] === midB[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        ops.push({ kind: "same", line: midA[i] });
        i++;
        j++;
      } else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1])) {
        ops.push({ kind: "del", line: midA[i++] });
      } else {
        ops.push({ kind: "add", line: midB[j++] });
      }
    }
  }
  ops.push(...a.slice(endA).map((line) => ({ kind: "same" as const, line })));
  return ops;
}


export type LineMark = "add" | "mod" | "del";

/**
 * Which lines of `to` changed since `from`, for an editor's change gutter:
 * added lines, modified lines (removed and added together), and "del" on the
 * line just after removed ones. Keys are 1-based line numbers in `to`. Myers'
 * diff, so scattered edits in a long file stay cheap; past `maxEdits` the
 * region between the first and last change is marked modified.
 */
export function changedLines(from: string, to: string, maxEdits = 3000): Map<number, LineMark> {
  const a = from.split("\n");
  const b = to.split("\n");
  const marks = new Map<number, LineMark>();
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return marks;
  // Lines as numbers: comparing ints is much faster than strings.
  const ids = new Map<string, number>();
  const id = (s: string) => {
    let n = ids.get(s);
    if (n === undefined) ids.set(s, (n = ids.size));
    return n;
  };
  const A = Int32Array.from(a.slice(start, endA), id);
  const B = Int32Array.from(b.slice(start, endB), id);
  const script = myers(A, B, maxEdits);
  if (!script) {
    for (let j = start; j < endB; j++) marks.set(j + 1, "mod");
    if (endB === start) marks.set(Math.min(start + 1, b.length), "del");
    return marks;
  }
  // Walk the script in hunks: runs of deletions and insertions between equal lines.
  let i = 0;
  let j = 0;
  let k = 0;
  while (k < script.length) {
    if (script[k] === 0) {
      i++;
      j++;
      k++;
      continue;
    }
    let dels = 0;
    const firstJ = j;
    while (k < script.length && script[k] !== 0) {
      if (script[k] === 1) {
        dels++;
        i++;
      } else j++;
      k++;
    }
    const adds = j - firstJ;
    for (let n = firstJ; n < j; n++) marks.set(start + n + 1, dels ? "mod" : "add");
    if (!adds) {
      // Removed lines: mark the line that now follows them (or the last line).
      const line = Math.min(start + j + 1, b.length);
      if (!marks.has(line)) marks.set(line, "del");
    }
  }
  return marks;
}

/** Myers' O((N+M)D) diff: 0 = same, 1 = delete from a, 2 = insert from b. Null past maxD edits. */
function myers(a: Int32Array, b: Int32Array, maxD: number): Uint8Array | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const off = max + 1;
  let v: Int32Array = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  // Backtrack from (n, m) through the saved frontiers.
  const out: number[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    v = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? k + 1 : k - 1;
    const prevX = v[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push(0);
      x--;
      y--;
    }
    if (x === prevX) {
      out.push(2);
      y--;
    } else {
      out.push(1);
      x--;
    }
  }
  while (x > 0 && y > 0) {
    out.push(0);
    x--;
    y--;
  }
  return Uint8Array.from(out.reverse());
}
