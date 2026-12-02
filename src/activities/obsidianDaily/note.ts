/**
 * Reading and editing meeting sections in a daily note, without touching anything else in it.
 *
 * A meeting section starts at its `<!-- calendar-meeting:<id> start:<iso> end:<iso> -->` comment and runs to the next
 * one, or the end of the note. Everything before the first is left alone. A Wispr Flow summary starts at its
 * `<!-- wispr-flow:<id> -->` comment and runs to the next heading, meeting comment, or the end of the note.
 */
import { DateTime } from "luxon";

const EVENT_MARKER = /^\s*<!--\s*calendar-meeting:(\S+)(.*?)-->\s*$/;
const WISPR_MARKER = /^\s*<!--\s*wispr-flow:(\S+)\s*-->\s*$/;
const ATTENDEES_LINE = /^\*\*Attendees:\*\*/;

export interface EventSection {
  id: string;
  start: Date | null;
  end: Date | null;
  /** Line of the section's comment. */
  line: number;
  /** Line after the section's last line. */
  endLine: number;
  /** Wispr Flow meeting already added to this section, if any. */
  wisprId: string | null;
  /** Line of the attendee list, if the section has one. */
  attendeesLine: number | null;
}

export interface ParsedNote {
  lines: string[];
  sections: EventSection[];
}

function markerTime(rest: string, key: string): Date | null {
  const value = rest.match(new RegExp(`(?:^|\\s)${key}:(\\S+)`))?.[1];
  if (!value) return null;
  const date = DateTime.fromISO(value, { setZone: true });
  return date.isValid ? date.toJSDate() : null;
}

/** Lines which open or close a fenced code block, so their contents aren't mistaken for headings or markers. */
function fenceToggles(lines: string[]): boolean[] {
  let fence: string | null = null;
  return lines.map((l) => {
    const marker = l.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1];
    if (!marker) return fence !== null;
    if (!fence) {
      fence = marker;
      return true;
    }
    if (marker[0] === fence[0] && marker.length >= fence.length) {
      fence = null;
      return true;
    }
    return true;
  });
}

export function parseDailyNote(text: string): ParsedNote {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const inFence = fenceToggles(lines);
  const sections: EventSection[] = [];
  lines.forEach((l, i) => {
    if (inFence[i]) return;
    const match = l.match(EVENT_MARKER);
    if (!match) return;
    if (sections.length) sections[sections.length - 1].endLine = i;
    sections.push({
      id: match[1],
      start: markerTime(match[2], "start"),
      end: markerTime(match[2], "end"),
      line: i,
      endLine: lines.length,
      wisprId: null,
      attendeesLine: null,
    });
  });
  for (const s of sections) {
    for (let i = s.line + 1; i < s.endLine; i++) {
      if (inFence[i]) continue;
      const wispr = lines[i].match(WISPR_MARKER);
      if (wispr && !s.wisprId) s.wisprId = wispr[1];
      if (s.attendeesLine === null && ATTENDEES_LINE.test(lines[i])) s.attendeesLine = i;
    }
  }
  return { lines, sections };
}

/** Event ids are compared without anything after them in the comment (start, end, or an old meetgeek id). */
export function hasEvent(note: ParsedNote, id: string) {
  return note.sections.some((s) => s.id === id);
}

export function allWisprIds(note: ParsedNote) {
  return note.sections.map((s) => s.wisprId).filter((id): id is string => Boolean(id));
}

function isoTime(date: Date, zone: string, allDay: boolean) {
  const d = DateTime.fromJSDate(date, { zone });
  return allDay ? d.toISODate()! : d.toISO({ suppressMilliseconds: true })!;
}

export function eventMarker(e: { id: string; start: Date; end: Date; allDay: boolean }, zone: string) {
  return `<!-- calendar-meeting:${e.id} start:${isoTime(e.start, zone, e.allDay)} end:${isoTime(e.end, zone, e.allDay)} -->`;
}

export function attendeesLine(attendees: string[]) {
  return `**Attendees:** ${attendees.join(", ")}`;
}

function trimTrailingBlank(lines: string[]) {
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  return lines;
}

/**
 * Adds a meeting section, in time order: just before the first section which starts later, else at the end. Existing
 * sections stay where they are. Does nothing if the meeting is already in the note.
 */
export function insertEvent(
  text: string,
  e: { id: string; title: string; start: Date; end: Date; allDay: boolean },
  attendees: string[],
  zone: string,
): string {
  const note = parseDailyNote(text);
  if (hasEvent(note, e.id)) return text;
  const block = [eventMarker(e, zone), `## ${e.title.replace(/\s*\n\s*/g, " ")}`, "", attendeesLine(attendees)];

  const before = note.sections.find((s) => s.start && s.start.getTime() > e.start.getTime());
  const lines = [...note.lines];
  if (!before) {
    const head = trimTrailingBlank(lines);
    return [...head, "", ...block, ""].join("\n");
  }
  // Keep a blank line between the previous section and this one, and between this one and the next.
  const head = trimTrailingBlank(lines.slice(0, before.line));
  const tail = lines.slice(before.line);
  return [...head, "", ...block, "", ...tail].join("\n");
}

/** Replaces a section's attendee list. */
export function replaceAttendees(text: string, id: string, attendees: string[]): string {
  const note = parseDailyNote(text);
  const section = note.sections.find((s) => s.id === id);
  if (!section || section.attendeesLine === null) return text;
  const line = attendeesLine(attendees);
  if (note.lines[section.attendeesLine] === line) return text;
  const lines = [...note.lines];
  lines[section.attendeesLine] = line;
  return lines.join("\n");
}

/** The items in an attendee list, e.g. ["[[@jane doe]]", "sam@example.org"]. */
export function attendeeItems(text: string, id: string): string[] | null {
  const note = parseDailyNote(text);
  const section = note.sections.find((s) => s.id === id);
  if (!section || section.attendeesLine === null) return null;
  const list = note.lines[section.attendeesLine].replace(ATTENDEES_LINE, "").trim();
  return list ? list.split(/,\s*/).map((s) => s.trim()).filter(Boolean) : [];
}

/**
 * Adds a Wispr Flow summary to the end of a meeting's section, after anything already written there. Does nothing if
 * the section already has a summary.
 */
export function appendWisprSummary(text: string, eventId: string, meetingId: string, summary: string): string {
  const note = parseDailyNote(text);
  const section = note.sections.find((s) => s.id === eventId);
  if (!section || section.wisprId) return text;
  const lines = [...note.lines];
  const body = trimTrailingBlank(lines.slice(0, section.endLine));
  const tail = lines.slice(section.endLine);
  const block = ["", `<!-- wispr-flow:${meetingId} -->`, ...summary.split("\n")];
  if (tail.length === 0) return [...body, ...block, ""].join("\n");
  return [...body, ...block, "", ...tail].join("\n");
}

/**
 * Makes a summary safe to put under a meeting: headings become bold lines, so the summary has no headings of its
 * own, and HTML comments are dropped, so it can't contain anything that looks like a section marker.
 */
export function flattenSummary(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const inFence = fenceToggles(lines);
  const out: string[] = [];
  const bold = (s: string) => {
    const text = s.trim().replace(/^\*\*(.*)\*\*$/, "$1").replace(/^__(.*)__$/, "$1").trim();
    return text ? `**${text}**` : "";
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence[i]) {
      out.push(line);
      continue;
    }
    const atx = line.match(/^\s{0,3}#{1,6}(?:\s+(.*?))?\s*#*\s*$/);
    if (atx) {
      out.push(bold(atx[1] || ""));
      continue;
    }
    // Setext heading: a line of text underlined with === or ---.
    const next = lines[i + 1];
    if (
      next !== undefined &&
      !inFence[i + 1] &&
      /^\s{0,3}(=+|-+)\s*$/.test(next) &&
      line.trim() !== "" &&
      !/^\s*([-*+>|]|\d+[.)])\s/.test(line)
    ) {
      out.push(bold(line));
      i++;
      continue;
    }
    out.push(line);
  }
  // Collapse runs of blank lines left behind, and trim the ends.
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function dailyNotePath(day: DateTime) {
  return `daily/${day.toFormat("yyyy/LL-LLL/yyyy-LL-dd")}.md`;
}

export function dailyNoteTemplate(day: DateTime) {
  return `---
publish: false
tags:
  - y${day.toFormat("yyyy")}
  - y${day.toFormat("yyyy")}m${day.toFormat("LLL")}
  - d${day.toFormat("dd")}m${day.toFormat("LLL")}
---
# ${day.toFormat("dd-MMMM-yyyy")}
`;
}
