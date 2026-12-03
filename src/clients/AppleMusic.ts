import { promises as fs } from "fs";
import { dirname } from "path";
import { createPrivateKey, sign, KeyObject } from "crypto";
import debug from "debug";

const DEBUG = debug("services:clients:appleMusic");

const API_BASE = "https://api.music.apple.com";
// Apple allows up to six months. Server tokens are re-signed well before they expire.
const SERVER_TOKEN_LIFETIME_S = 12 * 60 * 60;
const SERVER_TOKEN_REFRESH_S = 60 * 60;
// The token embedded in the connect page is visible to the browser, so it's kept short.
const BROWSER_TOKEN_LIFETIME_S = 60 * 60;

export interface AppleMusicArtwork {
  url: string;
  width?: number;
  height?: number;
}

export interface AppleMusicResource {
  id: string;
  type: string;
  href?: string;
  attributes?: {
    name?: string;
    artistName?: string;
    curatorName?: string;
    url?: string;
    artwork?: AppleMusicArtwork;
    playParams?: { id?: string; kind?: string; catalogId?: string; isLibrary?: boolean };
  };
}

interface Page {
  data: AppleMusicResource[];
  next?: string;
}

interface StoredState {
  musicUserToken?: string;
  connectedAt?: string;
}

export class AppleMusicAuthError extends Error {}

export interface AppleMusicCheck {
  ok: boolean;
  status: number;
  body: string;
}

const LOG_BODY_CHARS = 500;

/**
 * Reads the owner's listening history from the Apple Music API.
 *
 * The developer token is signed here from a MusicKit key. The Music User Token can only come from MusicKit JS in a
 * browser, so it's collected at /music/connect and kept in a JSON file. Apple doesn't say how long it lasts; when it
 * stops working, requests throw AppleMusicAuthError and the owner has to connect again.
 */
export class AppleMusic {
  private readonly key: KeyObject;
  private serverToken: { token: string; expiresAt: number } | null = null;
  private state: StoredState | null = null;

  constructor(
    private readonly teamId: string,
    private readonly keyId: string,
    privateKey: string,
    private readonly stateFile: string,
  ) {
    // Env vars often hold the .p8 with escaped newlines.
    this.key = createPrivateKey(privateKey.replace(/\\n/g, "\n"));
  }

  private signDeveloperToken(lifetimeS: number) {
    const now = Math.floor(Date.now() / 1000);
    const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${encode({ alg: "ES256", kid: this.keyId, typ: "JWT" })}.${encode({
      iss: this.teamId,
      iat: now,
      exp: now + lifetimeS,
    })}`;
    const signature = sign("sha256", Buffer.from(unsigned), { key: this.key, dsaEncoding: "ieee-p1363" });
    return { token: `${unsigned}.${signature.toString("base64url")}`, expiresAt: now + lifetimeS };
  }

  /** A short-lived developer token for MusicKit JS on the connect page. */
  browserDeveloperToken() {
    return this.signDeveloperToken(BROWSER_TOKEN_LIFETIME_S).token;
  }

  private developerToken() {
    const now = Math.floor(Date.now() / 1000);
    if (!this.serverToken || this.serverToken.expiresAt - now < SERVER_TOKEN_REFRESH_S) {
      this.serverToken = this.signDeveloperToken(SERVER_TOKEN_LIFETIME_S);
    }
    return this.serverToken.token;
  }

  private async load(): Promise<StoredState> {
    if (this.state) return this.state;
    try {
      this.state = JSON.parse(await fs.readFile(this.stateFile, "utf-8")) as StoredState;
    } catch {
      this.state = {};
    }
    return this.state;
  }

  async isConnected() {
    return Boolean((await this.load()).musicUserToken);
  }

  async setMusicUserToken(musicUserToken: string) {
    const data: StoredState = { musicUserToken, connectedAt: new Date().toISOString() };
    // Written first and moved into place, so a crash never leaves half a file.
    const tmp = `${this.stateFile}.tmp`;
    await fs.mkdir(dirname(this.stateFile), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.stateFile);
    this.state = data;
  }

  /** Sends a request, logging failures without the tokens. */
  private async request(path: string, developerToken: string, musicUserToken?: string) {
    const res = await fetch(new URL(path, API_BASE), {
      headers: {
        Authorization: `Bearer ${developerToken}`,
        ...(musicUserToken ? { "Music-User-Token": musicUserToken } : {}),
      },
    });
    const body = await res.text();
    if (!res.ok) DEBUG(`GET ${path} returned ${res.status}: ${body.slice(0, LOG_BODY_CHARS) || "(empty body)"}`);
    return { res, body };
  }

  private async get(path: string): Promise<Page> {
    const { musicUserToken } = await this.load();
    if (!musicUserToken) throw new AppleMusicAuthError("Apple Music isn't connected.");
    const { res, body } = await this.request(path, this.developerToken(), musicUserToken);
    if (res.status === 401 || res.status === 403) {
      throw new AppleMusicAuthError(`Apple Music rejected the tokens (${res.status}). Reconnect at /music/connect.`);
    }
    if (!res.ok) throw new Error(`Apple Music ${path} returned ${res.status}: ${body.slice(0, LOG_BODY_CHARS)}`);
    return JSON.parse(body) as Page;
  }

  /** Whether Apple accepts a developer token, on a catalog request that needs no user. */
  async checkDeveloperToken(developerToken = this.developerToken()): Promise<AppleMusicCheck> {
    const { res, body } = await this.request("/v1/storefronts/us", developerToken);
    return { ok: res.ok, status: res.status, body: body.slice(0, LOG_BODY_CHARS) };
  }

  /** Whether Apple accepts a Music User Token, on the cheapest request that needs one. */
  async checkUserToken(musicUserToken: string): Promise<AppleMusicCheck> {
    const { res, body } = await this.request("/v1/me/storefront", this.developerToken(), musicUserToken);
    return { ok: res.ok, status: res.status, body: body.slice(0, LOG_BODY_CHARS) };
  }

  /** Follows `next` links until `max` resources are collected or the list ends. */
  private async collect(path: string, max: number) {
    const out: AppleMusicResource[] = [];
    let next: string | undefined = path;
    while (next && out.length < max) {
      const page = await this.get(next);
      out.push(...page.data);
      next = page.next;
    }
    return out.slice(0, max);
  }

  /** Albums, playlists, and stations the owner has played a lot lately. */
  heavyRotation(max = 30) {
    return this.collect("/v1/me/history/heavy-rotation?limit=10", max);
  }

  /** Albums, playlists, and stations the owner played most recently, newest first. */
  recentlyPlayed(max = 30) {
    return this.collect("/v1/me/recent/played?limit=10", max);
  }
}
