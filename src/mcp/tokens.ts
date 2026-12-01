import { createHmac, randomBytes, timingSafeEqual } from "crypto";

// Signed OAuth tokens for the MCP endpoint: base64url(JSON payload) "." base64url(HMAC). The key is derived from the
// app secret. Kept apart from auth.ts, which needs the server's whole config, so local scripts can sign tokens too.

export type TokenType = "code" | "access" | "refresh" | "request";
export interface Payload {
  typ: TokenType;
  exp: number;
  jti: string;
  [k: string]: unknown;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");
export const now = () => Math.floor(Date.now() / 1000);

export function tokenSigner(secret: string) {
  const signingKey = createHmac("sha256", secret).update("mcp-oauth-tokens").digest();

  function sign(typ: TokenType, ttl: number, claims: Record<string, unknown>): string {
    const body = b64(JSON.stringify({ ...claims, typ, exp: now() + ttl, jti: randomBytes(12).toString("base64url") }));
    return `${body}.${b64(createHmac("sha256", signingKey).update(body).digest())}`;
  }

  function verify(token: string, typ: TokenType): Payload | null {
    const [body, mac] = token.split(".");
    if (!body || !mac) return null;
    const expected = createHmac("sha256", signingKey).update(body).digest();
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
      return payload.typ === typ && payload.exp > now() ? payload : null;
    } catch {
      return null;
    }
  }

  return { sign, verify };
}
