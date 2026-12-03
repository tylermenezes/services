import Express, { Router, Response } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { DateTime } from 'luxon';
import debug from 'debug';
import config from '@/config';
import { obsidian } from '@/clients';
import { notePath } from '@/utils';
import { isPublished, publishNote } from '@/utils/publishNote';
import { checkAppSecret, escapeHtml, page } from './ownerPage';

const DEBUG = debug('services:routes:notes');

const router = Router();

// Links to a note are JWTs with only the note's path (without .md, which is always added) and an expiry:
// {"alg":"HS256"}.{"sub":path,"exp":seconds}.
// Signed with a key derived from the app secret, so changing the secret revokes every link.
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
const HEADER = b64(JSON.stringify({ alg: 'HS256' }));
const signingKey = createHmac('sha256', config.app.secret).update('note-signatures').digest();
const mac = (data: string) => createHmac('sha256', signingKey).update(data).digest();

// Where shared notes are read. The page there fetches the markdown from /notes/<token> here.
const SHARE_URL = 'https://tyler.vc/n/';

const EXPIRIES: Record<string, { seconds: number; label: string }> = {
  hour: { seconds: 60 * 60, label: '1 hour' },
  day: { seconds: 24 * 60 * 60, label: '1 day' },
  week: { seconds: 7 * 24 * 60 * 60, label: '1 week' },
  month: { seconds: 30 * 24 * 60 * 60, label: '1 month' },
  year: { seconds: 365 * 24 * 60 * 60, label: '1 year' },
};
const DEFAULT_EXPIRY = 'week';

/** The note's path as it goes in a token: normalized, without .md. */
function tokenPath(input: string) {
  return notePath(input).replace(/\.md$/i, '');
}

/** The note a token's path refers to. Throws if it's outside the vault or hidden. */
export function notePathFromToken(sub: string) {
  return notePath(`${sub}.md`);
}

function signNotePath(sub: string, exp: number) {
  const unsigned = `${HEADER}.${b64(JSON.stringify({ sub, exp }))}`;
  return `${unsigned}.${b64(mac(unsigned))}`;
}

export function verifyNoteToken(token: string): { path: string; exp: number } | 'invalid' | 'expired' {
  const [header, body, signature, ...rest] = token.split('.');
  if (header !== HEADER || !body || !signature || rest.length > 0) return 'invalid';
  const expected = mac(`${header}.${body}`);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid';
  try {
    const { sub, exp } = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof sub !== 'string' || typeof exp !== 'number') return 'invalid';
    if (exp <= Date.now() / 1000) return 'expired';
    return { path: sub, exp };
  } catch {
    return 'invalid';
  }
}

const TITLE = 'Share a note';
const STYLE = `<style>
  input[type=text], select { width: 100%; box-sizing: border-box; padding: .5rem; font-size: 1rem; margin: .5rem 0 1rem; }
</style>`;

function sharePage(res: Response, body: string, status = 200) {
  page(res, TITLE, body, { status, head: STYLE });
}

function signForm(res: Response, { error, path = '', expiry = DEFAULT_EXPIRY, status = 200 }: {
  error?: string; path?: string; expiry?: string; status?: number;
} = {}) {
  const options = Object.entries(EXPIRIES)
    .map(([value, { label }]) => `<option value="${value}"${value === expiry ? ' selected' : ''}>${label}</option>`)
    .join('');
  sharePage(res, `<h1>Share a note</h1>
<p>Makes a link which returns a note's markdown, with citations filled in and other links removed.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/notes/sign">
  <label for="secret">App secret</label>
  <input type="password" id="secret" name="secret" autocomplete="current-password">
  <label for="path">Note path</label>
  <input type="text" id="path" name="path" value="${escapeHtml(path)}" placeholder="Folder/Note" autofocus>
  <label for="expiry">Expires after</label>
  <select id="expiry" name="expiry">${options}</select>
  <button type="submit">Make link</button>
</form>`, status);
}

export type LoadedNote = { status: 200; markdown: string } | { status: 401 | 404 };

/** A shared note's public markdown, or why it can't be shown: 404 if it doesn't exist, 401 if it isn't published. */
export async function loadSharedNote(path: string): Promise<LoadedNote> {
  const markdown = await obsidian.noteRead(path);
  if (markdown === null) return { status: 404 };
  if (!isPublished(markdown)) return { status: 401 };
  return { status: 200, markdown: await publishNote(markdown) };
}

router.get('/notes/sign', (_, res) => {
  signForm(res);
});

router.post('/notes/sign', Express.urlencoded({ extended: false }), async (req, res) => {
  const rawPath = String(req.body?.path ?? '');
  const expiry = String(req.body?.expiry ?? '');
  const check = checkAppSecret(req.body?.secret);
  if (check === 'locked') {
    signForm(res, { error: 'Too many wrong attempts. Try again later.', path: rawPath, expiry, status: 429 });
    return;
  }
  if (check === 'wrong') {
    signForm(res, { error: "That isn't the app secret.", path: rawPath, expiry, status: 401 });
    return;
  }
  if (!Object.hasOwn(EXPIRIES, expiry)) {
    signForm(res, { error: 'Choose when the link expires.', path: rawPath, status: 400 });
    return;
  }

  let sub: string;
  let path: string;
  try {
    if (!rawPath.trim()) throw new Error('Enter a note path.');
    sub = tokenPath(rawPath);
    path = notePathFromToken(sub);
  } catch (ex) {
    signForm(res, { error: ex instanceof Error ? ex.message : String(ex), path: rawPath, expiry, status: 400 });
    return;
  }
  const markdown = await obsidian.noteRead(path);
  if (markdown === null) {
    signForm(res, { error: `There's no note at ${path}.`, path: rawPath, expiry, status: 404 });
    return;
  }

  const exp = Math.floor(Date.now() / 1000) + EXPIRIES[expiry].seconds;
  const url = `${SHARE_URL}${signNotePath(sub, exp)}`;
  const expires = DateTime.fromSeconds(exp, { zone: config.app.timezone }).toLocaleString(DateTime.DATETIME_FULL);
  sharePage(res, `<h1>Link to ${escapeHtml(path)}</h1>
<label for="url">Link</label>
<input type="text" id="url" value="${escapeHtml(url)}" readonly autofocus>
<p>Expires ${escapeHtml(expires)}.</p>
${isPublished(markdown) ? '' : '<p class="error">This note doesn\'t have <code>publish: true</code> in its frontmatter, so the link won\'t work until it does.</p>'}
<p><a href="/notes/sign">Share another note</a></p>`);
});

router.get('/notes/:token', async (req, res) => {
  const result = verifyNoteToken(req.params.token);
  if (result === 'expired') {
    res.status(410).send('This link has expired.');
    return;
  }
  let path: string;
  try {
    if (result === 'invalid') throw new Error('Invalid token');
    path = notePathFromToken(result.path);
  } catch {
    res.status(403).send('Invalid link.');
    return;
  }

  try {
    const note = await loadSharedNote(path);
    if (note.status !== 200) {
      res.status(note.status).send(note.status === 404 ? 'Note not found.' : 'This note is not published.');
      return;
    }
    res
      .set({
        'Content-Type': 'text/markdown; charset=utf-8',
        // The token is the credential, so pages elsewhere may fetch it.
        'Access-Control-Allow-Origin': '*',
        'X-Robots-Tag': 'noindex',
        'Cache-Control': 'private, max-age=60',
      })
      .send(note.markdown);
  } catch (ex) {
    DEBUG(ex);
    res.status(500).send('Could not read note.');
  }
});

export default router;
