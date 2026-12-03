import Express, { Router, Response } from 'express';
import debug from 'debug';
import { wisprFlow } from '@/clients';
import { checkAppSecret, escapeHtml, page as ownerPage } from './ownerPage';

const DEBUG = debug('services:routes:wispr');

const router = Router();

const TITLE = 'Connect Wispr Flow';

function page(res: Response, body: string, status = 200) {
  ownerPage(res, TITLE, body, { status });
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
  const check = checkAppSecret(req.body?.secret);
  if (check === 'locked') {
    connectForm(res, 'Too many wrong attempts. Try again later.', 429);
    return;
  }
  if (check === 'wrong') {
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
