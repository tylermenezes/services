import { Response } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import config from '@/config';

// Shared by the pages where the owner connects an account. Failures are counted across all of them.
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const failures: number[] = [];
const secretDigest = createHash('sha256').update(config.app.secret).digest();

export const DEFAULT_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'";

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function page(
  res: Response,
  title: string,
  body: string,
  {
    status = 200,
    csp = DEFAULT_CSP,
    head = '',
    referrerPolicy = 'no-referrer',
  }: { status?: number; csp?: string; head?: string; referrerPolicy?: string } = {},
) {
  res
    .status(status)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': csp,
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': referrerPolicy,
    })
    .send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font: 16px/1.5 -apple-system, system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color: #222; }
  h1 { font-size: 1.25rem; } .error { color: #b00020; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: .5rem; font-size: 1rem; margin: .5rem 0 1rem; }
  button { padding: .5rem 1rem; font-size: 1rem; }
</style>${head}</head><body>${body}</body></html>`);
}

/** Checks a submitted app secret, refusing every attempt after too many recent wrong ones. */
export function checkAppSecret(secret: unknown): 'ok' | 'wrong' | 'locked' {
  const recent = failures.filter((t) => t > Date.now() - FAILURE_WINDOW_MS);
  failures.splice(0, failures.length, ...recent);
  if (failures.length >= MAX_FAILURES) return 'locked';
  const given = createHash('sha256').update(String(secret ?? '')).digest();
  if (!timingSafeEqual(given, secretDigest)) {
    failures.push(Date.now());
    return 'wrong';
  }
  return 'ok';
}
