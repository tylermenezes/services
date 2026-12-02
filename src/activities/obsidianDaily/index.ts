import schedule from 'node-schedule';
import { DateTime } from 'luxon';
import debug from 'debug';
import config from '@/config';
import { obsidian, wisprFlow, WisprMeeting } from '@/clients';
import {
  CalendarAttendee,
  CalendarEvent,
  getQualifyingEvents,
  otherAttendees,
} from '@/datasources/calendar';
import {
  addEmailToPersonNote,
  createPersonNote,
  findPersonNote,
  normalizePersonName,
  personNoteLinkName,
} from '@/datasources/contacts';
import {
  allWisprIds,
  appendWisprSummary,
  attendeeItems,
  dailyNotePath,
  dailyNoteTemplate,
  EventSection,
  flattenSummary,
  insertEvent,
  parseDailyNote,
  replaceAttendees,
} from './note';

const DEBUG = debug('services:activities:obsidianDaily');

const WINDOW_HOURS = 48;
// New people notes are only created for meetings this small; bigger ones only link people who already have notes.
const MAX_INVITEES_TO_CREATE_PEOPLE = 10;
// A Wispr recording and a meeting must overlap for at least this much of the shorter of the two to match.
const MIN_OVERLAP = 0.5;

const zone = () => config.app.timezone;

/** Changes to one daily note, applied to the latest copy of it just before it's written. */
type Edit = (text: string) => string;

// --- Attendees ---

interface ResolvedAttendee {
  /** What goes in the attendee list: a link, a name, or an email. */
  label: string;
  /** What the attendee is deduplicated by: their note, or the label. */
  key: string;
  linked: boolean;
}

async function resolveAttendee(a: CalendarAttendee, canCreate: boolean): Promise<ResolvedAttendee | null> {
  const match = await findPersonNote({ email: a.email, names: [a.name] });
  let path = match.path;
  if (path && match.matchedByName && a.email) {
    await addEmailToPersonNote(path, a.email).catch(DEBUG);
  } else if (!path && canCreate && match.name) {
    path = await createPersonNote(match.name, a.email);
  }
  if (path) {
    const label = `[[${personNoteLinkName(path)}]]`;
    return { label, key: path.toLowerCase(), linked: true };
  }
  const label = match.name || a.email;
  return label ? { label, key: label.toLowerCase(), linked: false } : null;
}

async function resolveAttendees(e: CalendarEvent): Promise<ResolvedAttendee[]> {
  const others = otherAttendees(e);
  const canCreate = others.length <= MAX_INVITEES_TO_CREATE_PEOPLE;
  const resolved: ResolvedAttendee[] = [];
  const seen = new Set<string>();
  for (const a of others) {
    const r = await resolveAttendee(a, canCreate);
    if (!r || seen.has(r.key)) continue;
    seen.add(r.key);
    resolved.push(r);
  }
  return resolved;
}

/**
 * For a meeting already in the note, links attendees listed as a plain name or email who now have a people note (or
 * can have one created). Linked attendees, and the order of the list, are left as they are.
 */
async function linkAttendeesEdit(text: string, e: CalendarEvent): Promise<Edit | null> {
  const items = attendeeItems(text, e.id);
  if (!items || items.every((i) => i.startsWith('[['))) return null;

  const others = otherAttendees(e);
  const canCreate = others.length <= MAX_INVITEES_TO_CREATE_PEOPLE;
  const updated: string[] = [];
  let changed = false;
  for (const item of items) {
    if (item.startsWith('[[')) {
      updated.push(item);
      continue;
    }
    const lower = item.toLowerCase();
    const attendee = others.find(
      (a) => a.email === lower || normalizePersonName(a.name)?.toLowerCase() === lower,
    );
    const r = attendee ? await resolveAttendee(attendee, canCreate) : null;
    if (r?.linked) {
      updated.push(r.label);
      changed = true;
    } else {
      updated.push(item);
    }
  }
  if (!changed) return null;
  // Linking can make two items the same person.
  const deduped = [...new Map(updated.map((u) => [u.toLowerCase(), u])).values()];
  return (t) => replaceAttendees(t, e.id, deduped);
}

// --- Wispr Flow ---

interface Candidate {
  day: string;
  section: EventSection;
  event: CalendarEvent | undefined;
}

function words(s: string | null | undefined) {
  return new Set((s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));
}

function jaccard<T>(a: Set<T>, b: Set<T>) {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const x of a) if (b.has(x)) both++;
  return both / (a.size + b.size - both);
}

/** How much two time ranges overlap, as a share of the shorter one. */
function overlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) {
  const start = Math.max(aStart.getTime(), bStart.getTime());
  const end = Math.min(aEnd.getTime(), bEnd.getTime());
  const shorter = Math.min(aEnd.getTime() - aStart.getTime(), bEnd.getTime() - bStart.getTime());
  if (end <= start) return 0;
  return shorter > 0 ? (end - start) / shorter : 1;
}

function sectionTitle(text: string, section: EventSection) {
  const lines = text.split('\n').slice(section.line + 1, section.endLine);
  return lines.find((l) => /^##\s/.test(l))?.replace(/^##\s+/, '') || null;
}

/** How well a recording matches a meeting, or 0 if it doesn't. Calendar ids win; otherwise times must overlap. */
function matchScore(c: Candidate, title: string | null, m: WisprMeeting) {
  const start = c.section.start;
  const end = c.section.end || c.section.start;
  const timeOverlap = start && end && m.start ? overlap(start, end, m.start, m.end || m.start) : 0;

  if (m.calendarId) {
    const id = m.calendarId.replace(/@google\.com$/i, '');
    if (id === c.section.id) return 10 + timeOverlap;
    // A recurring meeting's id, which every instance starts with: only the instance at the same time.
    if (c.section.id.startsWith(`${id}_`) && timeOverlap > 0) return 5 + timeOverlap;
  }
  if (timeOverlap < MIN_OVERLAP) return 0;

  const titleScore = jaccard(words(title), words(m.title));
  const myEmails = new Set((c.event ? otherAttendees(c.event) : []).map((a) => a.email).filter(Boolean));
  const theirEmails = new Set(m.attendees.map((a) => a.email).filter(Boolean));
  return timeOverlap + 0.3 * titleScore + 0.2 * jaccard(myEmails, theirEmails);
}

/**
 * Adds summaries of finished Wispr Flow recordings to the meetings they're of, in notes from the last two days. Each
 * recording is added once, to the meeting it matches best.
 */
async function wisprEdits(notes: Map<string, string>, events: Map<string, CalendarEvent>, now: DateTime) {
  const edits = new Map<string, Edit[]>();
  if (!(await wisprFlow.isAuthorized())) {
    DEBUG('Wispr Flow is not connected; authorize it at /wispr/connect to import meeting summaries.');
    return edits;
  }

  const used = new Set<string>();
  const candidates: (Candidate & { title: string | null })[] = [];
  const since = now.minus({ hours: WINDOW_HOURS });
  for (const [day, text] of notes) {
    const note = parseDailyNote(text);
    allWisprIds(note).forEach((id) => used.add(id));
    for (const section of note.sections) {
      if (section.wisprId || !section.start) continue;
      const end = section.end || section.start;
      if (end.getTime() > now.toMillis() || end.getTime() < since.toMillis()) continue;
      candidates.push({ day, section, event: events.get(section.id), title: sectionTitle(text, section) });
    }
  }
  if (!candidates.length) return edits;

  await wisprFlow.session(async (call) => {
    // A little extra on each end, for recordings started early or left running.
    const meetings = (await wisprFlow.searchMeetings(call, since.minus({ hours: 2 }).toJSDate(), now.toJSDate()))
      .filter((m) => !used.has(m.id));
    DEBUG(`${meetings.length} Wispr Flow recordings to match against ${candidates.length} meetings.`);

    const pairs = candidates
      .flatMap((c) => meetings.map((m) => ({ c, m, score: matchScore(c, c.title, m) })))
      .filter((p) => p.score > 0)
      .sort((a, b) => b.score - a.score);

    const matchedSections = new Set<string>();
    for (const { c, m } of pairs) {
      if (used.has(m.id) || matchedSections.has(c.section.id)) continue;
      // Search results may not include the summary, and a recording isn't done until it has one.
      const full = m.summary ? m : await wisprFlow.getMeeting(call, m.id);
      const summary = full?.summary ? flattenSummary(full.summary) : '';
      if (!summary) {
        DEBUG(`Wispr Flow recording ${m.id} matches ${c.section.id} but has no summary yet.`);
        // Set both aside for this run, so the meeting isn't given a worse match. Both are tried again next run.
        used.add(m.id);
        matchedSections.add(c.section.id);
        continue;
      }
      used.add(m.id);
      matchedSections.add(c.section.id);
      DEBUG(`Adding Wispr Flow summary ${m.id} to ${c.section.id} on ${c.day}.`);
      const list = edits.get(c.day) || [];
      list.push((t) => appendWisprSummary(t, c.section.id, m.id, summary));
      edits.set(c.day, list);
    }
  });
  return edits;
}

// --- Sync ---

function eventDay(e: CalendarEvent) {
  return e.allDay && e.startDay ? e.startDay : DateTime.fromJSDate(e.start, { zone: zone() }).toISODate()!;
}

function dayOf(iso: string) {
  return DateTime.fromISO(iso, { zone: zone() }).setLocale('en');
}

async function writeNote(day: string, original: string | null, edits: Edit[]) {
  const path = dailyNotePath(dayOf(day));
  // Edits are applied to the note as it is now, in case it changed in Obsidian while this run was working.
  const latest = await obsidian.noteRead(path);
  const base = latest ?? original ?? dailyNoteTemplate(dayOf(day));
  const updated = edits.reduce((text, edit) => edit(text), base);
  if (latest !== null && updated === latest) return;
  DEBUG(`${latest === null ? 'Creating' : 'Updating'} ${path}.`);
  await obsidian.noteWrite(path, updated);
}

export async function obsidianDaily() {
  const now = DateTime.now().setZone(zone());
  const events = getQualifyingEvents(
    now.minus({ hours: WINDOW_HOURS }).toJSDate(),
    now.plus({ hours: WINDOW_HOURS }).toJSDate(),
  );
  const eventsById = new Map(events.map((e) => [e.id, e]));
  DEBUG(`${events.length} meetings with other people in the next and last ${WINDOW_HOURS} hours.`);

  // Every day in the window, whether or not it has meetings, so recordings are matched to meetings already in notes.
  const days = new Set<string>(events.map(eventDay));
  for (let d = now.minus({ hours: WINDOW_HOURS }).startOf('day'); d <= now.plus({ hours: WINDOW_HOURS }); d = d.plus({ days: 1 }))
    days.add(d.toISODate()!);

  const notes = new Map<string, string>();
  const edits = new Map<string, Edit[]>();
  const addEdit = (day: string, edit: Edit) => edits.set(day, [...(edits.get(day) || []), edit]);

  for (const day of [...days].sort()) {
    const text = await obsidian.noteRead(dailyNotePath(dayOf(day)));
    const dayEvents = events.filter((e) => eventDay(e) === day);
    if (text === null && dayEvents.length === 0) continue;
    const current = text ?? dailyNoteTemplate(dayOf(day));
    notes.set(day, current);

    const note = parseDailyNote(current);
    for (const e of dayEvents) {
      try {
        if (note.sections.some((s) => s.id === e.id)) {
          const edit = await linkAttendeesEdit(current, e);
          if (edit) addEdit(day, edit);
        } else {
          const attendees = (await resolveAttendees(e)).map((a) => a.label);
          addEdit(day, (t) => insertEvent(t, e, attendees, zone()));
        }
      } catch (ex) {
        DEBUG(`Couldn't add ${e.id} to ${day}:`);
        DEBUG(ex);
      }
    }
  }

  try {
    // Apply the event edits first, so recordings can match meetings added in this run.
    const withEvents = new Map([...notes].map(([day, text]) => [day, (edits.get(day) || []).reduce((t, edit) => edit(t), text)]));
    for (const [day, list] of await wisprEdits(withEvents, eventsById, now)) list.forEach((edit) => addEdit(day, edit));
  } catch (ex) {
    if (ex instanceof Error && /unauthori[sz]ed|invalid_grant/i.test(`${ex.name} ${ex.message}`)) {
      DEBUG('Wispr Flow needs to be authorized again at /wispr/connect.');
    } else {
      DEBUG('Couldn\'t import Wispr Flow summaries:');
      DEBUG(ex);
    }
  }

  for (const [day, list] of edits) {
    try {
      await writeNote(day, notes.get(day) ?? null, list);
    } catch (ex) {
      DEBUG(`Couldn't write the note for ${day}:`);
      DEBUG(ex);
    }
  }
}

let queue = Promise.resolve();

/** Runs one at a time, so a slow run (waiting on Wispr's rate limit, say) never overlaps the next. */
function enqueue() {
  queue = queue.then(obsidianDaily).catch(DEBUG);
}

export function scheduleObsidianDaily() {
  schedule.scheduleJob('*/15 * * * *', enqueue);
  enqueue();
}
