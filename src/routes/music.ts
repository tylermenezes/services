import Express, { Router, Response } from 'express';
import { randomBytes } from 'crypto';
import debug from 'debug';
import { appleMusic } from '@/clients';
import { getTopMusic, musicUpdate } from '@/datasources';
import { sleep } from '@/utils/sleep';
import { checkAppSecret, escapeHtml, page as ownerPage } from './ownerPage';

const DEBUG = debug('services:routes:music');

const router = Router();

const TITLE = 'Connect Apple Music';
const MUSICKIT_JS = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';
const NONCE_LIFETIME_MS = 10 * 60 * 1000;
const LOG_DETAIL_CHARS = 1000;
// Apple rejects a Music User Token for a moment after issuing it.
const NEW_TOKEN_DELAY_MS = 1000;

// One-time codes handed out after the app secret is checked, so only that page can save a token or report errors.
const pendingNonces = new Map<string, number>();

function nonceIsValid(nonce: unknown) {
  const now = Date.now();
  for (const [n, expires] of pendingNonces) if (expires < now) pendingNonces.delete(n);
  return typeof nonce === 'string' && pendingNonces.has(nonce);
}

function page(res: Response, body: string, status = 200) {
  ownerPage(res, TITLE, body, { status });
}

function connectForm(res: Response, error?: string, status = 200) {
  page(res, `<h1>Connect Apple Music</h1>
<p>Lets this server read what you've been listening to, for the music on tyler.vc.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/music/connect">
  <label for="secret">App secret</label>
  <input type="password" id="secret" name="secret" autocomplete="current-password" autofocus>
  <button type="submit">Continue to Apple Music</button>
</form>`, status);
}

router.get('/music.json', async (_, res) => {
  res.send(getTopMusic());
});

router.get('/music/connect', async (_, res) => {
  if (!appleMusic) {
    page(res, '<h1>Apple Music isn\'t configured.</h1><p>Set APPLE_MUSIC_TEAM_ID, APPLE_MUSIC_KEY_ID, and APPLE_MUSIC_PRIVATE_KEY.</p>', 503);
    return;
  }
  connectForm(res);
});

// Only the owner can connect, since whoever does decides whose listening shows on the site.
// Only the owner can connect, since whoever does decides whose listening shows on the site.
router.post('/music/connect', Express.urlencoded({ extended: false }), async (req, res) => {
  if (!appleMusic) {
    page(res, '<h1>Apple Music isn\'t configured.</h1>', 503);
    return;
  }
  const check = checkAppSecret(req.body?.secret);
  if (check === 'locked') {
    connectForm(res, 'Too many wrong attempts. Try again later.', 429);
    return;
  }
  if (check === 'wrong') {
    connectForm(res, "That isn't the app secret.", 401);
    return;
  }

  // Checked up front, so a bad key shows Apple's error here instead of MusicKit's generic "Unauthorized" later.
  const developerToken = appleMusic.browserDeveloperToken();
  let tokenCheck;
  try {
    tokenCheck = await appleMusic.checkDeveloperToken(developerToken);
  } catch (ex) {
    DEBUG('Couldn\'t reach Apple to check the developer token:', ex);
    connectForm(res, `Couldn't reach Apple Music: ${ex instanceof Error ? ex.message : ex}`, 502);
    return;
  }
  if (!tokenCheck.ok) {
    page(res, `<h1>Apple rejected the developer token.</h1>
<p>Apple Music returned ${tokenCheck.status}${tokenCheck.body ? `: <code>${escapeHtml(tokenCheck.body)}</code>` : ' with no details'}.</p>
<p>Check APPLE_MUSIC_TEAM_ID, APPLE_MUSIC_KEY_ID, and APPLE_MUSIC_PRIVATE_KEY, and that the key has Media Services enabled.
A key made in the last few minutes may not be active yet.</p>
<p><a href="/music/connect">Try again</a>.</p>`, 502);
    return;
  }

  const nonce = randomBytes(32).toString('base64url');
  pendingNonces.set(nonce, Date.now() + NONCE_LIFETIME_MS);
  const scriptNonce = randomBytes(16).toString('base64');
  // Neither value can contain characters that end a script, but escape '<' anyway.
  const data = JSON.stringify({ developerToken, nonce }).replace(/</g, '\\u003c');

  ownerPage(res, TITLE, `<h1>Connect Apple Music</h1>
<p id="status">Loading MusicKit…</p>
<button id="connect" disabled>Sign in to Apple Music</button>
<script nonce="${scriptNonce}">
(() => {
  const { developerToken, nonce } = ${data};
  const status = document.getElementById('status');
  const button = document.getElementById('connect');

  // MusicKit errors keep their details in non-enumerable fields, so copy every own property except the stack.
  function describe(value) {
    if (value === null || typeof value !== 'object') return value;
    const out = {};
    for (const k of Object.getOwnPropertyNames(value)) {
      if (k === 'stack') continue;
      try { if (typeof value[k] !== 'function') out[k] = value[k]; } catch {}
    }
    return out;
  }

  // Shows a failure, and sends it to the server log.
  function fail(message, stage, ex) {
    status.textContent = message + ': ' + ((ex && (ex.description || ex.message)) || ex);
    status.className = 'error';
    console.error('[music/connect]', stage, ex);
    let body;
    try { body = JSON.stringify({ nonce, stage, detail: describe(ex) }); }
    catch { body = JSON.stringify({ nonce, stage, detail: String(ex) }); }
    fetch('/music/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true })
      .catch(() => {});
  }

  async function ready() {
    let music;
    try {
      music = await MusicKit.configure({ developerToken, app: { name: location.host, build: '1.0.0' } });
    } catch (ex) {
      fail('MusicKit didn\\'t start', 'configure-failed', ex);
      return;
    }

    status.textContent = 'Sign in with the Apple Account you listen on.';
    button.disabled = false;
    button.addEventListener('click', async () => {
      button.disabled = true;
      let token;
      try {
        token = await music.authorize();
      } catch (ex) {
        fail('Apple Music sign-in failed', 'authorize-failed', ex);
        button.disabled = false;
        return;
      }
      if (!token) {
        fail('Apple Music sign-in failed', 'no-token', 'Apple Music didn\\'t return a token');
        button.disabled = false;
        return;
      }
      status.textContent = 'Checking the sign-in with Apple Music…';
      try {
        const res = await fetch('/music/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nonce, token }),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(res.status + ' ' + text);
        const result = JSON.parse(text);
        if (result.userTokenCheck && !result.userTokenCheck.ok) {
          status.textContent = 'Saved, but Apple rejected the user token (' + result.userTokenCheck.status + '). '
            + 'The hourly refresh will try it again.';
          status.className = 'error';
        } else {
          status.textContent = 'Apple Music is connected.';
        }
        button.remove();
      } catch (ex) {
        fail('The server didn\\'t save the token', 'save-failed', ex);
        button.disabled = false;
      }
    });
  }

  if (window.MusicKit) ready();
  else document.addEventListener('musickitloaded', ready, { once: true });
  setTimeout(() => { if (!window.MusicKit) fail('MusicKit didn\\'t load', 'load-timeout', 'No MusicKit after 15 seconds'); }, 15000);
})();
</script>
<script src="${MUSICKIT_JS}" async></script>`, {
    // Apple's sign-in popup only opens its channel back to this page if document.referrer tells it this origin.
    // With no referrer, it keeps the token to itself and MusicKit reports "Unauthorized" when the popup closes.
    referrerPolicy: 'strict-origin',
    csp: [
      "default-src 'none'",
      `script-src 'nonce-${scriptNonce}' https://js-cdn.music.apple.com`,
      "connect-src 'self' https://*.apple.com",
      "img-src https: data:",
      "style-src 'unsafe-inline'",
      "frame-src https://*.apple.com",
      "worker-src blob: https://js-cdn.music.apple.com",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  });
});

// Where the connect page reports failures in the browser, so they show up in the server log.
router.post('/music/log', Express.json({ limit: '16kb' }), async (req, res) => {
  if (!nonceIsValid(req.body?.nonce)) {
    res.status(403).end();
    return;
  }
  const stage = String(req.body?.stage ?? '').slice(0, 64);
  let detail: string;
  try {
    detail = JSON.stringify(req.body?.detail ?? null);
  } catch {
    detail = String(req.body?.detail);
  }
  DEBUG(`Connect page: ${stage} ${detail.slice(0, LOG_DETAIL_CHARS)}`);
  res.status(204).end();
});

router.post('/music/token', Express.json({ limit: '16kb' }), async (req, res) => {
  if (!appleMusic) {
    res.status(503).send('Apple Music isn\'t configured.');
    return;
  }
  const nonce = req.body?.nonce;
  if (!nonceIsValid(nonce)) {
    res.status(403).send('This page has expired. Start again at /music/connect.');
    return;
  }
  const token = req.body?.token;
  if (typeof token !== 'string' || token.length === 0 || token.length > 8192) {
    res.status(400).send('No Music User Token.');
    return;
  }
  pendingNonces.delete(nonce);

  // Saved before the check, so a check that fails only because Apple was slow doesn't lose the token.
  await appleMusic.setMusicUserToken(token);
  await sleep(NEW_TOKEN_DELAY_MS);
  let userTokenCheck;
  try {
    userTokenCheck = await appleMusic.checkUserToken(token);
  } catch (ex) {
    DEBUG('Couldn\'t reach Apple to check the new user token:', ex);
  }
  DEBUG(userTokenCheck?.ok
    ? 'Apple Music connected.'
    : `Saved a new Music User Token, but Apple rejected it${userTokenCheck ? ` (${userTokenCheck.status})` : ''}.`);
  if (userTokenCheck?.ok) musicUpdate().catch((ex) => DEBUG(ex));
  res.json({ userTokenCheck: userTokenCheck ?? null });
});

export default router;
