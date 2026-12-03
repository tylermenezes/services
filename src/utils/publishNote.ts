import debug from "debug";
import YAML from "yaml";
import { findZoteroItemByNoteName, zoteroCitationMarkdown } from "@/datasources/zotero";
import { ready as zoteroReady } from "@/mcp/zotero";

const DEBUG = debug("services:utils:publishNote");

// [[target]], [[target#heading]], [[target|alias]], and embeds: ![[target]]
const WIKILINK = /(!?)\[\[([^\]]+)\]\]/g;
const FENCE = /^\s*(```|~~~)/;
// Inline code spans: a run of backticks, up to the next run of the same length.
const CODE_SPAN = /(`+)[\s\S]*?\1/g;

interface Link {
  embed: boolean;
  target: string;
  alias: string | null;
}

function parseLink(embed: string, inner: string): Link {
  const bar = inner.indexOf("|");
  return {
    embed: embed === "!",
    target: (bar === -1 ? inner : inner.slice(0, bar)).trim(),
    alias: bar === -1 ? null : inner.slice(bar + 1).trim() || null,
  };
}

/** A link target's note name, without any folder, heading, block, or extension. */
function noteName(target: string) {
  return target.replace(/[#^].*$/, "").split("/").pop()!.replace(/\.md$/i, "").trim();
}

function stripFrontmatter(lines: string[]) {
  if (lines[0]?.trim() !== "---") return lines;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end === -1) return lines;
  let start = end + 1;
  while (start < lines.length && !lines[start].trim()) start++;
  return lines.slice(start);
}

/** Whether the note's frontmatter has `publish: true`. Unparseable frontmatter counts as not published. */
export function isPublished(markdown: string): boolean {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return false;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end === -1) return false;
  try {
    return YAML.parse(lines.slice(1, end).join("\n"))?.publish === true;
  } catch {
    return false;
  }
}

/** Calls fn on each part of the line which isn't inline code, keeping code spans as they are. */
function outsideCode(line: string, fn: (text: string) => string) {
  let result = "";
  let last = 0;
  for (const match of line.matchAll(CODE_SPAN)) {
    result += fn(line.slice(last, match.index)) + match[0];
    last = match.index! + match[0].length;
  }
  return result + fn(line.slice(last));
}

/** Calls fn on each line outside fenced code blocks. */
function mapProse(lines: string[], fn: (line: string) => string) {
  let fence: string | null = null;
  return lines.map((line) => {
    const marker = line.match(FENCE)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = null;
      return line;
    }
    return fence ? line : outsideCode(line, fn);
  });
}

/** APA citations for the citation notes (named "&<citeKey>") linked from the note, by note name. */
async function citations(lines: string[]) {
  const names = new Set<string>();
  mapProse(lines, (text) => {
    for (const [, embed, inner] of text.matchAll(WIKILINK)) {
      const link = parseLink(embed, inner);
      if (!link.embed && noteName(link.target).startsWith("&")) names.add(noteName(link.target).slice(1));
    }
    return text;
  });

  const result = new Map<string, string>();
  if (names.size === 0) return result;
  try {
    await zoteroReady();
  } catch (ex) {
    DEBUG(`Citations unavailable: ${ex instanceof Error ? ex.message : ex}`);
    return result;
  }
  for (const name of names) {
    const item = findZoteroItemByNoteName(name);
    const citation = item && zoteroCitationMarkdown(item.bib);
    if (citation) result.set(name, citation);
    else DEBUG(`No Zotero citation for &${name}.`);
  }
  return result;
}

/**
 * Prepares a note for the public: removes frontmatter and embeds, replaces links to citation notes with their APA
 * citation, and replaces links to other notes with their text. Links to headings in the same note, and anything in
 * code, are left as they are.
 */
export async function publishNote(markdown: string): Promise<string> {
  const lines = stripFrontmatter(markdown.replace(/\r\n/g, "\n").split("\n"));
  const cited = await citations(lines);

  return mapProse(lines, (text) =>
    text.replace(WIKILINK, (match, embed: string, inner: string) => {
      const link = parseLink(embed, inner);
      if (link.embed) return "";
      if (link.target.startsWith("#")) return match;
      const name = noteName(link.target);
      if (name.startsWith("&")) return cited.get(name.slice(1)) ?? link.alias ?? name.slice(1);
      return link.alias ?? name;
    }),
  ).join("\n");
}
