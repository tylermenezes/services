import Express, { Request, Router } from 'express';
import debug from 'debug';
import { omnifocus, rankAfter } from '@/clients';
import { checkAppSecret } from './ownerPage';

const DEBUG = debug('services:routes:pebble');

const router = Router();

// Longer transcriptions get a shortened task name, with the full text in the note.
const MAX_NAME_LENGTH = 120;
// The app retries on 408/429/5xx with the same X-Index-Delivery ID, so remember recent ones to avoid duplicate tasks.
const MAX_REMEMBERED_DELIVERIES = 500;
const deliveries = new Set<string>();

/** The app secret, from `Authorization: Bearer <secret>` (or a bare `Authorization: <secret>`). */
function secretFrom(req: Request) {
  const auth = req.get('authorization') ?? '';
  return auth.replace(/^Bearer\s+/i, '').trim();
}

/** The `transcription` field of the body, which the app sends as multipart/form-data, or as JSON if set to. */
async function transcriptionFrom(req: Request): Promise<string> {
  const type = req.get('content-type') ?? '';
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return '';
  if (type.startsWith('application/json')) {
    const body = JSON.parse(req.body.toString('utf8'));
    return typeof body?.transcription === 'string' ? body.transcription : '';
  }
  if (type.startsWith('multipart/form-data')) {
    const form = await new Response(req.body, { headers: { 'content-type': type } }).formData();
    const value = form.get('transcription');
    return typeof value === 'string' ? value : '';
  }
  return '';
}

/** Trims, and drops the period from a single sentence, which reads better as a task. Leaves text with more than one. */
function clean(transcription: string) {
  const text = transcription.trim();
  return text.endsWith('.') && text.indexOf('.') === text.length - 1 ? text.slice(0, -1).trimEnd() : text;
}

function taskFor(transcription: string) {
  const oneLine = transcription.replace(/\s+/g, ' ');
  if (oneLine.length <= MAX_NAME_LENGTH) return { name: oneLine };
  const cut = oneLine.slice(0, MAX_NAME_LENGTH);
  const name = `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : MAX_NAME_LENGTH)}…`;
  return { name, note: transcription };
}

/**
 * Webhook for the Pebble app's Index 01 integration. Set the payload to include the transcription; each non-empty
 * transcription is added to the OmniFocus inbox.
 */
router.post('/pebble/index', Express.raw({ type: () => true, limit: '50mb' }), async (req, res) => {
  const check = checkAppSecret(secretFrom(req));
  if (check === 'locked') {
    res.status(429).send('Too many wrong attempts. Try again later.');
    return;
  }
  if (check === 'wrong') {
    res.status(401).send("That isn't the app secret.");
    return;
  }
  if (!omnifocus) {
    res.status(503).send('OmniFocus is not configured.');
    return;
  }

  let transcription: string;
  try {
    transcription = clean(await transcriptionFrom(req));
  } catch (ex) {
    DEBUG(ex);
    res.status(400).send("Couldn't read the request body.");
    return;
  }

  // Lets the app's "test" button confirm the endpoint and secret without adding a task.
  if (req.get('x-index-test') === 'true') {
    res.status(200).send('Test received; nothing added.');
    return;
  }
  if (!transcription) {
    res.status(200).send('No transcription; nothing added.');
    return;
  }

  const delivery = req.get('x-index-delivery');
  if (delivery && deliveries.has(delivery)) {
    res.status(200).send('Already added.');
    return;
  }

  try {
    const { id } = await omnifocus.addTask({
      ...taskFor(transcription),
      tagIds: [],
      rank: (m) => rankAfter([...m.tasks.values()].filter((t) => t.inbox && !t.parentId).map((t) => t.rank)),
    });
    if (delivery) {
      deliveries.add(delivery);
      if (deliveries.size > MAX_REMEMBERED_DELIVERIES) deliveries.delete(deliveries.values().next().value!);
    }
    DEBUG(`Added Index transcription to the OmniFocus inbox as ${id}.`);
    res.status(200).send('Added to the OmniFocus inbox.');
  } catch (ex) {
    DEBUG(ex);
    // 5xx makes the app retry later.
    res.status(502).send(`Couldn't add to OmniFocus: ${ex instanceof Error ? ex.message : ex}`);
  }
});

export default router;
