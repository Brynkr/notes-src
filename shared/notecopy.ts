// "Duplicate" in a note's right-click menu: what the copy's title and text are.

import { setConfluenceLink } from "./confluence.ts";
import { extractTitle, splitFrontMatter } from "./markdown.ts";

/**
 * The copy of a note: "(copy)" after its title, the rest as it was, except its link to a
 * Confluence page. Two notes linked to one page would each send the other's changes away.
 */
export function copyOf(text: string, path: string): { title: string; text: string } {
  const title = `${extractTitle(text, path)} (copy)`;
  const whole = setConfluenceLink(text, null);
  const { body } = splitFrontMatter(whole);
  const head = whole.slice(0, whole.length - body.length);
  // Its "# Title" line gets the new title; a note without one gets one.
  const lines = body.split("\n");
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s{0,3}(```|~~~)/.test(lines[i])) fenced = !fenced;
    if (fenced || !/^\s{0,3}#[ \t]+\S/.test(lines[i])) continue;
    lines[i] = `# ${title}${lines[i].endsWith("\r") ? "\r" : ""}`;
    return { title, text: head + lines.join("\n") };
  }
  return { title, text: `${head}# ${title}\n\n${body}` };
}
