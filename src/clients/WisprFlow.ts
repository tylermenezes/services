import { promises as fs } from "fs";
import { dirname } from "path";
import { randomBytes } from "crypto";
import debug from "debug";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { auth, OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { sleep } from "@/utils/sleep";

const DEBUG = debug("services:clients:wisprFlow");

const PAGE_LIMIT = 50;
const RATE_LIMIT_WAIT_MS = 60_000;

interface StoredState {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  discovery?: OAuthDiscoveryState;
}

/** Keeps Wispr Flow's OAuth registration and tokens in a JSON file, so they survive restarts. */
class FileOAuthProvider implements OAuthClientProvider {
  private data: StoredState | null = null;
  /** Where to send the user to authorize, set when the SDK starts the authorization flow. */
  pendingAuthorizationUrl: URL | null = null;
  /** The state parameter sent with the last authorization request, to check against the callback. */
  pendingState: string | null = null;

  constructor(
    private readonly file: string,
    private readonly callbackUrl: string,
  ) {}

  private async load(): Promise<StoredState> {
    if (this.data) return this.data;
    try {
      this.data = JSON.parse(await fs.readFile(this.file, "utf-8")) as StoredState;
    } catch {
      this.data = {};
    }
    return this.data;
  }

  private async update(change: Partial<StoredState>) {
    const data = { ...(await this.load()), ...change };
    for (const key of Object.keys(change) as (keyof StoredState)[]) if (change[key] === undefined) delete data[key];
    this.data = data;
    // Written first and moved into place, so a crash never leaves half a file.
    const tmp = `${this.file}.tmp`;
    await fs.mkdir(dirname(this.file), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  get redirectUrl() {
    return this.callbackUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: `${new URL(this.callbackUrl).host} daily notes`,
      redirect_uris: [this.callbackUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid offline_access",
    };
  }

  state() {
    this.pendingState = randomBytes(16).toString("base64url");
    return this.pendingState;
  }

  async clientInformation() {
    return (await this.load()).client;
  }

  async saveClientInformation(client: OAuthClientInformationMixed) {
    await this.update({ client });
  }

  async tokens() {
    return (await this.load()).tokens;
  }

  async saveTokens(tokens: OAuthTokens) {
    DEBUG("Saving new tokens.");
    await this.update({ tokens });
  }

  redirectToAuthorization(url: URL) {
    this.pendingAuthorizationUrl = url;
  }

  async saveCodeVerifier(codeVerifier: string) {
    await this.update({ codeVerifier });
  }

  async codeVerifier() {
    const verifier = (await this.load()).codeVerifier;
    if (!verifier) throw new Error("No PKCE code verifier saved; start again at /wispr/connect.");
    return verifier;
  }

  async saveDiscoveryState(discovery: OAuthDiscoveryState) {
    await this.update({ discovery });
  }

  async discoveryState() {
    return (await this.load()).discovery;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    DEBUG(`Invalidating ${scope} credentials.`);
    if (scope === "all") await this.update({ client: undefined, tokens: undefined, codeVerifier: undefined, discovery: undefined });
    else if (scope === "client") await this.update({ client: undefined });
    else if (scope === "tokens") await this.update({ tokens: undefined });
    else if (scope === "verifier") await this.update({ codeVerifier: undefined });
    else if (scope === "discovery") await this.update({ discovery: undefined });
  }
}

export interface WisprMeeting {
  id: string;
  title: string | null;
  start: Date | null;
  end: Date | null;
  /** The calendar event the recording is linked to, if any. */
  calendarId: string | null;
  attendees: { name: string | null; email: string | null }[];
  /** The AI summary, as markdown. Null until the meeting has been processed. */
  summary: string | null;
  raw: Record<string, unknown>;
}

type Json = Record<string, unknown>;

function pick<T = unknown>(obj: Json | null | undefined, ...keys: string[]): T | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key] as T;
  }
  return undefined;
}

function toDate(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}

function summaryText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value === "object") {
    const text = pick<string>(value as Json, "markdown", "text", "content", "summary");
    return typeof text === "string" ? text.trim() || null : null;
  }
  return null;
}

function toMeeting(raw: Json): WisprMeeting | null {
  // Some tools wrap the meeting, e.g. { meeting: {...} }.
  const m = (pick<Json>(raw, "meeting") as Json) || raw;
  const id = pick<string>(m, "meeting_id", "id", "uuid");
  if (!id) return null;
  const people = pick<unknown[]>(m, "attendees", "participants") || [];
  return {
    id: String(id),
    title: pick<string>(m, "title", "name", "meeting_title", "summary_title") || null,
    start: toDate(pick(m, "start", "start_time", "starts_at", "started_at", "start_at")),
    end: toDate(pick(m, "end", "end_time", "ends_at", "ended_at", "end_at")),
    calendarId: pick<string>(m, "calendar_id", "calendar_event_id", "event_id") || null,
    attendees: people.map((p) =>
      typeof p === "string"
        ? p.includes("@") ? { name: null, email: p.toLowerCase() } : { name: p, email: null }
        : {
            name: pick<string>(p as Json, "name", "display_name") || null,
            email: (pick<string>(p as Json, "email") || (pick<string[]>(p as Json, "emails") || [])[0] || null)?.toLowerCase() || null,
          },
    ),
    summary: summaryText(pick(m, "summary", "ai_summary")),
    raw: m,
  };
}

/** The first array in a paged response, whatever it's called. */
function resultArray(page: Json): Json[] {
  for (const key of ["meetings", "results", "items", "data"]) if (Array.isArray(page[key])) return page[key] as Json[];
  const first = Object.values(page).find(Array.isArray);
  return (first as Json[]) || [];
}

/**
 * Wispr Flow's notetaker, through its remote MCP server, which is the only API it offers. Authorized once in a
 * browser at /wispr/connect; after that the SDK refreshes tokens itself.
 */
export class WisprFlow {
  readonly provider: FileOAuthProvider;
  private loggedTools = false;

  constructor(
    private readonly mcpUrl: string,
    stateFile: string,
    callbackUrl: string,
  ) {
    this.provider = new FileOAuthProvider(stateFile, callbackUrl);
  }

  async isAuthorized() {
    return Boolean(await this.provider.tokens());
  }

  /** Starts authorization, returning where to send the user, or null if already authorized. */
  async beginAuthorization(): Promise<URL | null> {
    this.provider.pendingAuthorizationUrl = null;
    // Throw away old tokens, so the SDK goes to the browser flow instead of refreshing.
    await this.provider.invalidateCredentials("tokens");
    const result = await auth(this.provider, { serverUrl: this.mcpUrl });
    return result === "REDIRECT" ? this.provider.pendingAuthorizationUrl : null;
  }

  /** Exchanges the code from the authorization callback for tokens. */
  async finishAuthorization(code: string, state: string | undefined) {
    if (!this.provider.pendingState || state !== this.provider.pendingState)
      throw new Error("The authorization state doesn't match; start again at /wispr/connect.");
    await auth(this.provider, { serverUrl: this.mcpUrl, authorizationCode: code });
    this.provider.pendingState = null;
  }

  /** Connects for the length of fn, so a sync makes all its calls over one session. */
  async session<T>(fn: (call: (name: string, args?: Json) => Promise<Json>) => Promise<T>): Promise<T> {
    const client = new Client({ name: "svc-daily-notes", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(this.mcpUrl), { authProvider: this.provider });
    await client.connect(transport);
    try {
      if (!this.loggedTools) {
        // Wispr doesn't document its tools, so log what it offers to make mismatches easy to spot.
        const { tools } = await client.listTools();
        DEBUG(`Tools: ${tools.map((t) => `${t.name}(${Object.keys(t.inputSchema?.properties || {}).join(", ")})`).join("; ")}`);
        this.loggedTools = true;
      }
      return await fn((name, args = {}) => this.callTool(client, name, args));
    } finally {
      await client.close().catch(() => {});
    }
  }

  private async callTool(client: Client, name: string, args: Json, retried = false): Promise<Json> {
    const result = await client.callTool({ name, arguments: args });
    const text = ((result.content as { type: string; text?: string }[]) || [])
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    if (result.isError) {
      if (!retried && /too many requests|rate limit/i.test(text)) {
        DEBUG(`${name} was rate limited; waiting a minute.`);
        await sleep(RATE_LIMIT_WAIT_MS);
        return this.callTool(client, name, args, true);
      }
      throw new Error(`${name} failed: ${text}`);
    }
    if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent as Json;
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? { results: parsed } : parsed;
    } catch {
      return { text };
    }
  }

  /** Meetings in a time range, newest first, following pages until the end. */
  async searchMeetings(call: (name: string, args?: Json) => Promise<Json>, since: Date, until: Date): Promise<WisprMeeting[]> {
    const meetings: WisprMeeting[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGE_LIMIT; page++) {
      const result = await call("search_meetings", {
        since: since.toISOString(),
        until: until.toISOString(),
        ...(cursor ? { cursor } : {}),
      });
      meetings.push(...resultArray(result).map(toMeeting).filter((m): m is WisprMeeting => Boolean(m)));
      cursor = pick<string>(result, "next_cursor", "cursor") || undefined;
      if (!cursor || pick(result, "has_more") === false) break;
    }
    return meetings;
  }

  /** One meeting, with its summary. */
  async getMeeting(call: (name: string, args?: Json) => Promise<Json>, meetingId: string): Promise<WisprMeeting | null> {
    return toMeeting(await call("get_meeting", { meeting_id: meetingId }));
  }
}
