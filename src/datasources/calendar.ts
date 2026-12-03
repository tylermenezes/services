import schedule from 'node-schedule';
import IcalExpander from 'ical-expander';
import { DateTime } from 'luxon';
import fetch from 'cross-fetch';
import config from '@/config';
import { Event, Time } from 'ical.js';
import debug from 'debug';

const DEBUG = debug('services:datasources:calendar');

type ExtendedEvent = Event & { organizer?: string, recurrenceId?: Time };

export interface CalendarAttendee {
  email: string | null;
  /** The name on the invite, if it's a name and not just the email again. */
  name: string | null;
  partstat: string | null;
  cutype: string | null;
}

export interface CalendarEvent {
  /** Google's event id: the UID without "@google.com", plus "_<original start>" for an instance of a recurring event. */
  id: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  /** For all-day events, the day it starts on, as yyyy-MM-dd. */
  startDay: string | null;
  organizer: string | null;
  attendees: CalendarAttendee[];
}

// Events are only kept for this window around now. Parsing a whole feed into ical.js objects takes hundreds of MB for a
// feed with years of history, so each update parses only what's near now, keeps plain objects, and drops the rest.
const WINDOW_BEFORE_DAYS = 14;
const WINDOW_AFTER_DAYS = 60;

// Each feed's events in the window, from its last good fetch.
const feedEvents: (CalendarEvent[] | null)[] = [];

/** The yyyyMMdd date of an iCalendar date or date-time line, or null if there isn't one. */
function icsLineDate(line: string): string | null {
  const value = line.slice(line.lastIndexOf(':') + 1);
  return /^\d{8}/.test(value) ? value.slice(0, 8) : null;
}

/**
 * Removes events which end before the cutoff from an iCalendar feed, as text, so they're never parsed: one-off events,
 * recurring events whose UNTIL has passed, and changed instances of a recurring event which were moved from and to
 * before the cutoff. Recurring events with no end, and any event whose dates can't be read, are kept.
 */
export function pruneIcs(ics: string, cutoff: Date): string {
  const cutoffDay = DateTime.fromJSDate(cutoff, { zone: 'utc' }).toFormat('yyyyMMdd');
  const out: string[] = [];
  let block: string[] | null = null;

  for (const line of ics.split(/\r?\n/)) {
    if (block === null) {
      if (line === 'BEGIN:VEVENT') block = [line];
      else out.push(line);
      continue;
    }
    block.push(line);
    if (line !== 'END:VEVENT') continue;

    let start: string | null = null;
    let end: string | null = null;
    let recurrenceId: string | null = null;
    let rrule: string | null = null;
    for (const l of block) {
      if (/^DTSTART[;:]/.test(l)) start = icsLineDate(l);
      else if (/^DTEND[;:]/.test(l)) end = icsLineDate(l);
      else if (/^RECURRENCE-ID[;:]/.test(l)) recurrenceId = icsLineDate(l);
      else if (/^RRULE:/.test(l)) rrule = l;
    }
    const last = end ?? start;
    const until = rrule?.match(/UNTIL=(\d{8})/)?.[1] ?? null;
    const old = rrule
      ? until !== null && until < cutoffDay
      : last !== null && last < cutoffDay && (recurrenceId === null || recurrenceId < cutoffDay);
    if (!old) out.push(...block);
    block = null;
  }
  // An unterminated event at the end is kept, and left for the parser to complain about.
  if (block) out.push(...block);
  return out.join('\r\n');
}

/** A feed's events which overlap the window, as plain objects. */
function feedWindowEvents(ics: string, after: Date, before: Date): CalendarEvent[] {
  const expander = new IcalExpander({ ics: pruneIcs(ics, after), maxIterations: 5000 });
  const { events, occurrences } = expander.between(after, before);
  return [
    ...(events as ExtendedEvent[]),
    ...occurrences
      .map(o => ({
        uid: o.item.uid,
        summary: o.item.summary,
        startDate: o.startDate,
        endDate: o.endDate,
        description: o.item.description,
        location: o.item.location,
        attendees: o.item.attendees,
        component: o.item.component,
        recurrenceId: o.recurrenceId,
      }) as unknown as ExtendedEvent),
  ].map((e) => {
    const organizer = e.component.getFirstProperty('organizer')?.getFirstValue();
    if (typeof organizer === 'string') e.organizer = organizer.replace(/^mailto:/i, '');
    return toCalendarEvent(e);
  });
}

/**
 * Events overlapping a time range, sorted by start. Only events within the window around now kept at the last update
 * are known. Events on more than one calendar are returned once, but each instance of a recurring event is kept.
 */
export function getEvents(after: Date, before: Date): CalendarEvent[] {
  const matching = new Map<string, CalendarEvent>();
  for (const events of feedEvents) {
    for (const e of events || []) {
      if (e.end >= after && e.start <= before) matching.set(e.id, e);
    }
  }
  return [...matching.values()].sort((a, b) => a.start.getTime() - b.start.getTime());
}

function pad(n: number) {
  return String(n).padStart(2, '0');
}

/** Formats a recurrence id the way Google does in event ids: yyyyMMdd for all-day events, else UTC yyyyMMddTHHmmssZ. */
function recurrenceSuffix(t: Time) {
  if (t.isDate) return `${t.year}${pad(t.month)}${pad(t.day)}`;
  return DateTime.fromJSDate(t.toJSDate(), { zone: 'utc' }).toFormat("yyyyMMdd'T'HHmmss'Z'");
}

const BASE32HEX = '0123456789abcdefghijklmnopqrstuv';

function base32hex(s: string) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of Buffer.from(s, 'utf-8')) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32HEX[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Google Calendar's id for an event, which is what existing daily notes use. Events made in Google Calendar use their
 * UID; Google gives events from elsewhere (Outlook, Apple) "_" and their UID in lowercase base32hex.
 */
export function eventId(e: ExtendedEvent) {
  const uid = e.uid || '';
  const base = /@google\.com$/i.test(uid) ? uid.replace(/@google\.com$/i, '') : `_${base32hex(uid)}`;
  return e.recurrenceId ? `${base}_${recurrenceSuffix(e.recurrenceId)}` : base;
}

function toCalendarEvent(e: ExtendedEvent): CalendarEvent {
  const attendees = (e.attendees || []).map((a): CalendarAttendee => {
    const value = String(a.getFirstValue() ?? '');
    const email = /^mailto:/i.test(value) ? value.replace(/^mailto:/i, '').trim().toLowerCase() : null;
    const cn = a.getParameter('cn')?.trim() || null;
    return {
      email,
      name: cn && !cn.includes('@') ? cn : null,
      partstat: a.getParameter('partstat')?.toUpperCase() || null,
      cutype: a.getParameter('cutype')?.toUpperCase() || null,
    };
  });
  const allDay = e.startDate.isDate;
  return {
    id: eventId(e),
    title: (e.summary || '').trim() || '(No title)',
    start: e.startDate.toJSDate(),
    end: (e.endDate || e.startDate).toJSDate(),
    allDay,
    startDay: allDay ? `${e.startDate.year}-${pad(e.startDate.month)}-${pad(e.startDate.day)}` : null,
    organizer: e.organizer?.toLowerCase() || null,
    attendees,
  };
}

function isMe(a: { email: string | null, name: string | null }) {
  const myEmails = config.app.myEmails.map(e => e.toLowerCase());
  return (a.email && myEmails.includes(a.email))
    || (a.name && a.name.toLowerCase() === config.app.myName.toLowerCase());
}

function isResource(a: CalendarAttendee) {
  return a.cutype === 'ROOM'
    || a.cutype === 'RESOURCE'
    || Boolean(a.email?.endsWith('@resource.calendar.google.com'))
    || Boolean(a.email?.endsWith('@group.calendar.google.com'));
}

/** The people on an event other than me, leaving out rooms and other resources. */
export function otherAttendees(e: CalendarEvent) {
  return e.attendees.filter(a => !isMe(a) && !isResource(a));
}

/**
 * Events with at least one person other than me invited, which I haven't declined. Events on more than one calendar
 * are only returned once.
 */
export function getQualifyingEvents(after: Date, before: Date): CalendarEvent[] {
  return getEvents(after, before).filter(e => {
    if (e.title.includes('Hours Due')) return false;
    if (e.attendees.some(a => isMe(a) && a.partstat === 'DECLINED')) return false;
    return otherAttendees(e).length > 0;
  });
}

export function getEventsOnDay(date: Date) {
  return getEvents(
    DateTime.fromJSDate(date).startOf('day').toJSDate(),
    DateTime.fromJSDate(date).endOf('day').toJSDate()
  );
}

export function getEventsToday() {
  return getEventsOnDay(DateTime.now().toJSDate());
}

export function getEventsTomorrow() {
  return getEventsOnDay(DateTime.now().plus({ days: 1 }).toJSDate());
}

let updating = false;

async function calendarUpdate() {
  // A slow update (on a throttled CPU, say) is left to finish rather than overlapped by the next one.
  if (updating) {
    DEBUG('Previous calendar update still running, skipping.');
    return;
  }
  updating = true;
  try {
    await updateFeeds();
  } finally {
    updating = false;
  }
}

async function updateFeeds() {
  DEBUG('Updating calendars.');
  const newCalendars = await Promise.all(
    config.calendars.map(url => fetch(url)
      .catch(e => {
        DEBUG(`Error fetching calendar: ${e}`);
        return null;
      })
      .then(r => r?.text?.() || null)
      .then(text => {
        if (!text?.trim?.()?.startsWith('BEGIN:VCALENDAR')) {
          DEBUG(`Error fetching calendar: ${(text || '').slice(0, 200).replace(/\n/g, ' ')}`);
          return null;
        }
        return text;
      })
    )
  );
  const now = DateTime.now();
  const after = now.minus({ days: WINDOW_BEFORE_DAYS }).toJSDate();
  const before = now.plus({ days: WINDOW_AFTER_DAYS }).toJSDate();
  // Parsed one at a time, letting requests through in between. A feed which fails to fetch or parse keeps its last
  // good events, rather than its events disappearing until the next update.
  const fetched = newCalendars.filter(Boolean).length;
  for (let i = 0; i < newCalendars.length; i++) {
    const ics = newCalendars[i];
    newCalendars[i] = null; // So each feed's text can be freed once it's parsed.
    if (!ics) continue;
    try {
      feedEvents[i] = feedWindowEvents(ics, after, before);
    } catch (e) {
      DEBUG(`Error parsing calendar: ${e}`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  DEBUG(
    `${fetched} of ${config.calendars.length} calendars fetched; ${feedEvents.reduce((n, e) => n + (e?.length || 0), 0)} events kept.`,
  );
}

export async function scheduleCalendarUpdate() {
  await calendarUpdate();
  schedule.scheduleJob('*/15 * * * *', calendarUpdate);
}
