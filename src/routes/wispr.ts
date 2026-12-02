import Express, { Router, Response } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import debug from 'debug';
import config from '@/config';
import { wisprFlow } from '@/clients';

const DEBUG = debug('services:routes:wispr');

const router = Router();

const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const failures: number[] = [];
const secretDigest = createHash('sha256').update(config.app.secret).digest();

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function page(res: Response, body: string, status = 200) {
  res
    .status(status)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    })
    .send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect Wispr Flow</title>
<style>
  body { font: 16px/1.5 -apple-system, system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color: #222; }
  h1 { font-size: 1.25rem; } .error { color: #b00020; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: .5rem; font-size: 1rem; margin: .5rem 0 1rem; }
  button { padding: .5rem 1rem; font-size: 1rem; }
</style></head><body>${body}</body></html>`);
}

function connectForm(res: Response, error?: string, status = 200) {
  page(res, `<h1>Connect Wispr Flow</h1>
<p>Lets this server read your Wispr Flow meeting notes, to add their summaries to your daily notes.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/wispr/connect">
  <label for="secret">App secret</label>
  <input type="password" id="secret" name="secret" autocomplete="current-password" autofocus>
  <button type="submit">Continue to Wispr Flow</button>
</form>`, status);
}

router.get('/wispr/connect', async (_, res) => {
  connectForm(res);
});

// Only the owner can start authorization, since whoever finishes it decides whose meetings the server reads.
router.post('/wispr/connect', Express.urlencoded({ extended: false }), async (req, res) => {
  const recent = failures.filter((t) => t > Date.now() - FAILURE_WINDOW_MS);
  failures.splice(0, failures.length, ...recent);
  if (failures.length >= MAX_FAILURES) {
    connectForm(res, 'Too many wrong attempts. Try again later.', 429);
    return;
  }
  const given = createHash('sha256').update(String(req.body?.secret ?? '')).digest();
  if (!timingSafeEqual(given, secretDigest)) {
    failures.push(Date.now());
    connectForm(res, "That isn't the app secret.", 401);
    return;
  }

  try {
    const url = await wisprFlow.beginAuthorization();
    if (!url) {
      page(res, '<h1>Wispr Flow is connected.</h1>');
      return;
    }
    res.redirect(302, url.href);
  } catch (ex) {
    DEBUG(ex);
    connectForm(res, `Couldn't start authorization: ${ex instanceof Error ? ex.message : ex}`, 502);
  }
});

router.get('/wispr/callback', async (req, res) => {
  if (req.query.error) {
    page(res, `<h1>Wispr Flow wasn't connected.</h1><p>${escapeHtml(String(req.query.error_description || req.query.error))}</p>`, 400);
    return;
  }
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : undefined;
  if (!code) {
    page(res, '<h1>No authorization code.</h1><p><a href="/wispr/connect">Start again</a>.</p>', 400);
    return;
  }
  try {
    await wisprFlow.finishAuthorization(code, state);
    DEBUG('Wispr Flow connected.');
    page(res, '<h1>Wispr Flow is connected.</h1><p>Meeting summaries will show up in your daily notes.</p>');
  } catch (ex) {
    DEBUG(ex);
    page(res, `<h1>Wispr Flow wasn't connected.</h1><p>${escapeHtml(ex instanceof Error ? ex.message : String(ex))}</p><p><a href="/wispr/connect">Start again</a>.</p>`, 400);
  }
});

export default router;
