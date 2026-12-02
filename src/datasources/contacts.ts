import { contacts, obsidian } from "@/clients";
import schedule from "node-schedule";
import { markdownFrontmatter, parseVCard, VCardContact } from "@/utils";
import debug from "debug";

const DEBUG = debug("services:datasources:contacts");

const PEOPLE_PREFIX = "people/@";

interface PersonNoteFrontmatter {
  email?: string | string[];
  tel?: string | string[];
  org?: string;
  title?: string;
  photo?: string;
}

let vcards: Record<keyof typeof contacts | "obsidian", VCardContact[]> = {
  apple: [],
  codeday: [],
  obsidian: [],
};

export function getContacts() {
  return vcards;
}

type ContactQuery = { givenName?: string; familyName?: string; email?: string };

/** Emails from a vCard or frontmatter value: a string, a comma-separated string, or a list. Lowercased. */
export function emailList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  const values = Array.isArray(value) ? value : [value];
  return values
    .flatMap((v) => String(v).split(","))
    .map((e) => e.trim().replace(/^mailto:/i, "").toLowerCase())
    .filter((e) => e.includes("@"));
}

export function getContact(
  query: ContactQuery,
  source?: keyof typeof contacts,
): VCardContact | null {
  const sourceCards = source ? vcards[source] : Object.values(vcards).flat();
  const email = query.email?.trim().toLowerCase();

  return (
    sourceCards.find((c) => {
      if (email) return emailList(c.email).includes(email);
      return (
        c.givenName.toLowerCase() === query.givenName?.toLowerCase() &&
        c.familyName.toLowerCase() === query.familyName?.toLowerCase()
      );
    }) || null
  );
}

/**
 * Turns a name as it appears on an invite into "First Last": drops a trailing "(Company)", and reorders
 * "Last, First". Null if what's left isn't a name.
 */
export function normalizePersonName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let name = raw.replace(/^["']+|["']+$/g, "").trim();
  if (name.includes("@")) return null;
  name = name.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const comma = name.match(/^([^,]+),\s*([^,]+)$/);
  if (comma) name = `${comma[2]} ${comma[1]}`;
  // Characters which aren't allowed in Obsidian note names.
  name = name.replace(/[\\/:*?"<>|#^[\]]/g, "").replace(/\s+/g, " ").trim();
  return name || null;
}

/** The people note a name would have: people/@<name, lowercased>.md */
function personNotePath(name: string) {
  return `${PEOPLE_PREFIX}${name.toLowerCase()}.md`;
}

/** The name a people note links by: its file name without "people/" and ".md", e.g. "@jane doe". */
export function personNoteLinkName(path: string) {
  return path.slice("people/".length).replace(/\.md$/, "");
}

function peopleNotes(): [string, Record<string, unknown> | null][] {
  return [...obsidian.frontmatterCache.entries()].filter(([path]) => path.startsWith(PEOPLE_PREFIX));
}

function findPersonNoteByEmail(email: string): string | null {
  for (const [path, fm] of peopleNotes()) {
    if (emailList(fm?.email).includes(email)) return path;
  }
  return null;
}

function findPersonNoteByName(name: string): string | null {
  const lower = name.toLowerCase();
  for (const [path, fm] of peopleNotes()) {
    if (path.toLowerCase() === personNotePath(lower)) return path;
    const aliases = Array.isArray(fm?.aliases) ? fm.aliases : fm?.aliases ? [fm.aliases] : [];
    if (aliases.some((a) => String(a).replace(/^@/, "").trim().toLowerCase() === lower)) return path;
  }
  return null;
}

export interface PersonMatch {
  /** The people note, if there is one. */
  path: string | null;
  /** The best name known for the person, from their note, contacts, or the invite. */
  name: string | null;
  /** Whether the note was found by name rather than email, so doesn't list the email yet. */
  matchedByName: boolean;
}

/**
 * Finds the people note for someone: first by an email listed in a note's frontmatter, then by the name in my contacts
 * for that email, then by the name given (from an invite or elsewhere).
 */
export async function findPersonNote(person: { email?: string | null; names?: (string | null | undefined)[] }): Promise<PersonMatch> {
  await obsidian.ready;
  const email = person.email?.trim().toLowerCase() || null;

  if (email) {
    const path = findPersonNoteByEmail(email);
    if (path) return { path, name: null, matchedByName: false };
  }

  const contact = email ? getContact({ email }, "apple") || getContact({ email }, "codeday") : null;
  const names = [contact?.name, ...(person.names || [])].map(normalizePersonName).filter((n): n is string => Boolean(n));

  for (const name of names) {
    const path = findPersonNoteByName(name);
    if (path) return { path, name, matchedByName: true };
  }
  return { path: null, name: names[0] || null, matchedByName: false };
}

function capitalizeName(name: string) {
  // Leave names which already have capitals ("McDonald", "van der Werf") as they are.
  if (name !== name.toLowerCase()) return name;
  return name.replace(/(^|[\s-])(\p{L})/gu, (_, sep: string, c: string) => sep + c.toUpperCase());
}

function yamlString(value: string) {
  return /^[\w.+-]+@[\w.-]+$/.test(value) ? value : JSON.stringify(value);
}

/** Creates a people note, with the email in its frontmatter so it's found by email next time. Returns its path. */
export async function createPersonNote(name: string, email: string | null): Promise<string> {
  const path = personNotePath(name);
  if (await obsidian.noteExists(path)) return path;

  const lines = ["---", "publish: false", "tags:", "  - person"];
  if (email) lines.push(`email: ${yamlString(email)}`);
  lines.push("---", `# ${capitalizeName(name)}`, "");
  DEBUG(`Creating ${path}.`);
  await obsidian.noteWrite(path, lines.join("\n"));
  obsidian.frontmatterCache.set(path, { publish: false, tags: ["person"], ...(email ? { email } : {}) });
  return path;
}

/** Adds an email to a people note's frontmatter, if the note doesn't have one yet. */
export async function addEmailToPersonNote(path: string, email: string): Promise<void> {
  const fm = obsidian.frontmatterCache.get(path);
  if (fm && fm.email !== undefined && fm.email !== null && fm.email !== "") return;

  const data = await obsidian.noteRead(path);
  if (data === null) return;
  const lines = data.split("\n");
  const close = lines[0]?.trim() === "---" ? lines.findIndex((l, i) => i > 0 && l.trim() === "---") : -1;
  if (close === -1) {
    lines.unshift("---", `email: ${yamlString(email)}`, "---");
  } else {
    if (lines.slice(1, close).some((l) => /^email\s*:/.test(l))) return;
    lines.splice(close, 0, `email: ${yamlString(email)}`);
  }
  const updated = lines.join("\n");
  DEBUG(`Adding ${email} to ${path}.`);
  await obsidian.noteWrite(path, updated);
  obsidian.frontmatterCache.set(path, { ...(fm || {}), email });
}

async function contactsUpdate() {
  DEBUG(`Updating contacts.`);
  const cardDavPromise = Promise.all(
    Object.entries(contacts).map(async ([source, client]) => {
      try {
        await client.login();
        const addressBooks = await client.fetchAddressBooks();
        const cards = (
          await client.fetchVCards({ addressBook: addressBooks[0] })
        )
          .map((c) => {
            try {
              return parseVCard(c.data, source);
            } catch {
              return null;
            }
          })
          .filter(Boolean) as VCardContact[];

        DEBUG(`${cards.length} contacts fetched from ${source}.`);
        vcards[source as keyof typeof contacts] = cards;
      } catch (ex) {
        DEBUG(`Error fetching contacts from ${source}:`);
        DEBUG(ex);
      }
    }),
  );

  const peopleNoteNames = (await obsidian.noteList()).filter((n) =>
    n.startsWith(PEOPLE_PREFIX),
  );
  vcards["obsidian"] = (await obsidian.noteReadMulti(peopleNoteNames))
    .map((n): VCardContact | null => {
      let fm = {} as PersonNoteFrontmatter;
      try {
        fm = markdownFrontmatter<PersonNoteFrontmatter>(n.data) || {};
      } catch (ex) {}
      const names = n.path.slice(PEOPLE_PREFIX.length).replace(/\.md$/, "").split(" ");
      let givenName: string | undefined;
      let familyName: string | undefined;

      if (names.length === 0) {
        return null;
      } else if (names.length === 1) {
        givenName = names[0];
        familyName = "";
      } else if (names.length === 2) {
        givenName = names[0];
        familyName = names[1];
      } else if (names.length === 3) {
        givenName = names[0];
        familyName = names.slice(1).join(" ");
      } else {
        givenName = `${names[0]} ${names[1]}`;
        familyName = names.slice(2).join(" ");
      }

      const emails = emailList(fm?.email);
      const tels = fm?.tel ? (Array.isArray(fm.tel) ? fm.tel : String(fm.tel).split(",")).map((t) => String(t).trim()) : [];
      return {
        source: "obsidian",
        uid: n.path,
        givenName,
        familyName,
        name: [givenName, familyName].join(" "),
        email: emails.length > 1 ? emails : emails[0],
        tel: tels.length > 1 ? tels : tels[0],
        org: fm?.org,
        title: fm?.title,
        photo: fm?.photo,
      };
    })
    .filter(Boolean) as VCardContact[];
  DEBUG(`${vcards["obsidian"].length} contacts fetched from obsidian.`);
  await cardDavPromise;
}

export async function scheduleContactsUpdate() {
  await contactsUpdate();
  schedule.scheduleJob("3 */6 * * *", contactsUpdate);
}
