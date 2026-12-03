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

// Each feed's last good copy, parsed. Parsing takes seconds for a large feed and blocks the event loop, so it's done
// once per change to a feed, not on every read.
const lastGood: ({ ics: string, expander: IcalExpander } | null)[] = [];
let calendars: IcalExpander[] = [];
export function getEvents(after: Date, before: Date) {
  const matchingEvents = Object.fromEntries(
    calendars
      .flatMap(c => {
        const { events, occurrences } = c.between(after, before);
        return [
          ...events,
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
            }) as unknown as ExtendedEvent)
        ]
        .map((e: ExtendedEvent) => {
          if (
            e.component.getFirstProperty("organizer")
            && typeof e.component.getFirstProperty("organizer").getFirstValue() === 'string'
          ) {
            e.organizer = e.component
              .getFirstProperty("organizer")
              .getFirstValue()
              .replace(/^mailto:/i, '');
          }
          return e;
        });
      })
      .sort((a, b) => a.startDate.toJSDate() < b.startDate.toJSDate() ? -1 : 1)
      // Deduplicate events which are on more than one calendar, but keep each instance of a recurring event.
      .map(e => [eventId(e), e])
  );

  return Object.values(matchingEvents);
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
  const events = getEvents(after, before).map(toCalendarEvent);
  return events.filter(e => {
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

async function calendarUpdate() {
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
  // A feed which fails to fetch keeps its last good copy, rather than its events disappearing until the next update.
  newCalendars.forEach((ics, i) => {
    if (!ics || lastGood[i]?.ics === ics) return;
    try {
      lastGood[i] = { ics, expander: new IcalExpander({ ics, maxIterations: 5000 }) };
    } catch (e) {
      DEBUG(`Error parsing calendar: ${e}`);
    }
  });
  calendars = lastGood.filter((c): c is NonNullable<typeof c> => Boolean(c)).map(c => c.expander);
  DEBUG(`${newCalendars.filter(Boolean).length} of ${config.calendars.length} calendars fetched.`)
}

export async function scheduleCalendarUpdate() {
  await calendarUpdate();
  schedule.scheduleJob('*/15 * * * *', calendarUpdate);
}
