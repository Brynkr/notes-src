// Project logs (the dictation add-on). A project log is a note with
// `project-log: true` in its front matter. Each meeting is a note of its own
// (made from the log, with `project-log-meeting: <log's path>` in its front
// matter and a link back), holding Attendees, Summary, Decisions, Actions and
// the Transcript. The log keeps a section Notes rewrites on request: every
// meeting with its date, every decision made so far, and the actions still open,
// so whoever picks the project up (an engineer, the project manager) has the
// whole story in one place. Pure: no Node or DOM APIs.

const FM_RE = /^(﻿?---[ \t]*\r?\n)([\s\S]*?)(\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$))/;

/** A front matter field's value (unquoted), or null. */
export function frontMatterField(text: string, key: string): string | null {
  const fm = FM_RE.exec(text);
  if (!fm) return null;
  const m = new RegExp(`^${key.replace(/[-]/g, "\\-")}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(fm[2]);
  return m ? m[1].replace(/^(["'])(.*)\1$/, "$2") : null;
}

/** Set (or with null, remove) a front matter field, adding front matter if there's none. */
export function setFrontMatterField(text: string, key: string, value: string | null): string {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const fm = FM_RE.exec(text);
  const line = value === null ? null : `${key}: ${value}`;
  if (!fm) return line ? `---${nl}${line}${nl}---${nl}${text}` : text;
  const lines = fm[2].split(/\r?\n/).filter((l) => !new RegExp(`^${key}:`).test(l));
  if (line) lines.push(line);
  const after = text.slice(fm[0].length);
  if (!lines.some((l) => l.trim())) return after.replace(/^(\r?\n)+/, "");
  return `${fm[1]}${lines.join(nl)}${fm[3]}${after}`;
}

export function isProjectLog(text: string): boolean {
  return /^(true|yes|on)$/i.test(frontMatterField(text, "project-log") ?? "");
}

export function setProjectLog(text: string, on: boolean): string {
  return setFrontMatterField(text, "project-log", on ? "true" : null);
}

/** The log a meeting note belongs to (its path), or null. */
export function meetingOf(text: string): string | null {
  return frontMatterField(text, "project-log-meeting");
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
export function stamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A new meeting note for a log: its title and text (the transcript goes under "## Transcript"). */
export function meetingNote(logTitle: string, logPath: string, when: Date, what = "Meeting"): { title: string; text: string } {
  const title = `${logTitle} — ${what} ${stamp(when)}`;
  const text = [
    "---",
    `project-log-meeting: ${logPath}`,
    `meeting: ${stamp(when)}`,
    "---",
    `# ${title}`,
    "",
    `Part of [[${logTitle}]].`,
    "",
    "## Attendees",
    "",
    "- ",
    "",
    "## Summary",
    "",
    "",
    "## Decisions",
    "",
    "- ",
    "",
    "## Actions",
    "",
    "- [ ] ",
    "",
    "## Transcript",
    "",
    "",
  ].join("\n");
  return { title, text };
}

/** Where a transcript goes: the end of the "## Transcript" section (or of the note). */
export function transcriptPos(text: string): number {
  const m = /^## Transcript[ \t]*$/m.exec(text);
  if (!m) return text.length;
  const after = m.index + m[0].length;
  const next = /^#{1,2} /m.exec(text.slice(after + 1));
  if (!next) return text.length;
  // Just before the next heading, after any blank lines.
  let end = after + 1 + next.index;
  while (end > after && text[end - 1] === "\n" && text[end - 2] === "\n") end--;
  return end;
}

export interface MeetingInfo {
  path: string;
  title: string;
  /** "YYYY-MM-DD HH:MM" from front matter, or "" */
  when: string;
  decisions: string[];
  actions: { text: string; done: boolean }[];
}

/** Lines of a "## <name>" section. */
function section(body: string, name: string): string[] {
  const re = new RegExp(`^## ${name}[ \\t]*$`, "im");
  const m = re.exec(body);
  if (!m) return [];
  const rest = body.slice(m.index + m[0].length);
  const end = /^#{1,2} /m.exec(rest);
  return (end ? rest.slice(0, end.index) : rest).split(/\r?\n/);
}

export function parseMeeting(path: string, title: string, text: string): MeetingInfo {
  const when = frontMatterField(text, "meeting") ?? "";
  const body = text.replace(FM_RE, "");
  const decisions: string[] = [];
  for (const l of section(body, "Decisions")) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/.exec(l);
    if (m) decisions.push(m[1]);
  }
  // "Decision: …" lines anywhere (marked while recording) count too.
  for (const l of body.split(/\r?\n/)) {
    const m = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?Decision:(?:\*\*|__)?\s*(.*\S)\s*$/i.exec(l);
    if (m && !decisions.includes(m[1])) decisions.push(m[1]);
  }
  const actions: MeetingInfo["actions"] = [];
  for (const l of section(body, "Actions")) {
    const m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*\S)\s*$/.exec(l);
    if (m) actions.push({ text: m[2], done: m[1] !== " " });
  }
  return { path, title, when, decisions, actions };
}

export const LOG_START = "<!-- project-log:start (Notes rewrites this part: Refresh the project log) -->";
export const LOG_END = "<!-- project-log:end -->";

function link(m: MeetingInfo): string {
  return `[[${m.title}]]`;
}

/** The log's own part: meetings newest first, decisions oldest first (the order they were made), open actions. */
export function renderLog(meetings: MeetingInfo[], now: Date): string {
  const by = [...meetings].sort((a, b) => (a.when || a.title).localeCompare(b.when || b.title));
  const out = [LOG_START, "", `## Meetings (${meetings.length})`, ""];
  if (!by.length) out.push("None yet. Record one from this note's menu (right-click it in the list), or with the microphone button.");
  for (const m of [...by].reverse()) {
    const bits = [m.decisions.length ? `${m.decisions.length} decision${m.decisions.length === 1 ? "" : "s"}` : "", m.actions.filter((a) => !a.done).length ? `${m.actions.filter((a) => !a.done).length} open action${m.actions.filter((a) => !a.done).length === 1 ? "" : "s"}` : ""].filter(Boolean);
    out.push(`- ${m.when ? `${m.when} — ` : ""}${link(m)}${bits.length ? ` · ${bits.join(", ")}` : ""}`);
  }
  out.push("", "## Decisions so far", "");
  const decided = by.flatMap((m) => m.decisions.map((d) => `- ${m.when ? `${m.when.slice(0, 10)}: ` : ""}${d} (${link(m)})`));
  out.push(...(decided.length ? decided : ["None recorded yet. Write them under “## Decisions” in a meeting note, or start a line with “Decision:”."]));
  out.push("", "## Open actions", "");
  const open = by.flatMap((m) => m.actions.filter((a) => !a.done).map((a) => `- [ ] ${a.text} (${link(m)})`));
  out.push(...(open.length ? open : ["None open."]));
  out.push("", `_Updated ${stamp(now)}._`, "", LOG_END);
  return out.join("\n");
}

/**
 * Put the rendered part into the log: in place of the old one, or at the end. The old one is the
 * last start marker with an end marker after it and no other start between them, so markers the
 * owner deleted or doubled never make the refresh take in their text (it once paired the first
 * start with the first end: delete the end line, write below it, and two refreshes later that
 * writing was replaced).
 */
export function applyLog(logText: string, rendered: string): string {
  let at = -1;
  let end = -1;
  for (let a = logText.indexOf(LOG_START); a >= 0; ) {
    const b = logText.indexOf(LOG_END, a + LOG_START.length);
    if (b < 0) break;
    const next = logText.indexOf(LOG_START, a + LOG_START.length);
    if (next < 0 || next > b) {
      at = a;
      end = b;
    }
    a = next;
  }
  if (at >= 0) return logText.slice(0, at) + rendered + logText.slice(end + LOG_END.length);
  return `${logText.replace(/\s*$/, "")}\n\n${rendered}\n`;
}
