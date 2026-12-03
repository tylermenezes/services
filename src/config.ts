import { config as loadEnv } from "dotenv";
loadEnv();

const missing = [
  "TODOIST_API_KEY",
  "OBSIDIAN_CV_NOTE",
  "TRIPIT_CONSUMER_KEY",
  "TRIPIT_CONSUMER_SECRET",
  "APPLE_USERNAME",
  "APPLE_APP_PASSWORD",
  "GOOGLE_USERNAME",
  "GOOGLE_APP_PASSWORD",
  "TIMESHIFTER_EMAIL",
  "TIMESHIFTER_PASSWORD",
  "IGNITE_TICKETTAILOR_KEY",
  "IGNITE_SLACK_WEBHOOK",
  "MY_EMAILS",
  "MY_NAME",
  "APP_SECRET",
  "IGNITE_COGNITOFORMS_FORM_ID",
  "IGNITE_COGNITOFORMS_API_KEY",
  "TEX_SERVER",
  "OPENROUTER_KEY",
].filter((e) => !process.env[e]);
if (missing.length > 0)
  throw new Error(`The following envvars are required: ${missing.join(", ")}`);

export default {
  app: {
    secret: process.env.APP_SECRET!,
    port: process.env.PORT || 3000,
    myEmails: process.env.MY_EMAILS!.split(",").filter(Boolean),
    myName: process.env.MY_NAME!,
    disableDatasourceUpdates: process.env.DISABLE_DATASOURCE_UPDATES === "1",
    disableActivities: process.env.DISABLE_ACTIVITIES === "1",
    // Which day a meeting is on, for daily notes. Not the system zone, which is UTC on Fly.
    timezone: process.env.TIMEZONE || process.env.OMNIFOCUS_TIMEZONE || "America/Los_Angeles",
    debug: process.env.NODE_ENV !== "production",
    db: process.env.DB!,
    // Where the server is reachable, for OAuth metadata and redirects.
    publicUrl: (process.env.PUBLIC_URL || "https://svc.tyler.vc").replace(/\/+$/, ""),
    // Lets OAuth clients identify themselves with http:// or private-network metadata URLs. For local testing only.
    allowInsecureOAuthClients: process.env.OAUTH_DANGEROUSLY_ALLOW_INSECURE_CLIENTS === "1",
  },
  todoist: {
    apiKey: process.env.TODOIST_API_KEY!,
  },
  apple: {
    username: process.env.APPLE_USERNAME!,
    appPassword: process.env.APPLE_APP_PASSWORD!,
  },
  google: {
    username: process.env.GOOGLE_USERNAME!,
    appPassword: process.env.GOOGLE_APP_PASSWORD!,
  },
  ignite: {
    tickettailorKey: process.env.IGNITE_TICKETTAILOR_KEY!,
    slackWebhook: process.env.IGNITE_SLACK_WEBHOOK!,
    cognitoformsApiKey: process.env.IGNITE_COGNITOFORMS_API_KEY!,
    cognitoformsFormId: process.env.IGNITE_COGNITOFORMS_FORM_ID!,
    benaroyaPerformanceId: process.env.IGNITE_BENAROYA_PERFORMANCE_ID!,
    benaroyaFacilityId: process.env.IGNITE_BENAROYA_FACILITY_ID!,
    benaroyaScreenIds: process.env
      .IGNITE_BENAROYA_SCREEN_IDS!.split(",")
      .filter(Boolean),
  },
  timeshifter: {
    email: process.env.TIMESHIFTER_EMAIL!,
    password: process.env.TIMESHIFTER_PASSWORD!,
    token: process.env.TIMESHIFTER_TOKEN, // Useful to avoid multiple calls to login() for debugging
  },
  appleMusic: {
    // Optional; /music.json stays empty if any of these is unset. From a MusicKit key in the Apple Developer portal.
    teamId: process.env.APPLE_MUSIC_TEAM_ID,
    keyId: process.env.APPLE_MUSIC_KEY_ID,
    // The contents of the .p8 file. Newlines may be escaped as \n.
    privateKey: process.env.APPLE_MUSIC_PRIVATE_KEY,
    // The Music User Token from /music/connect. On the persistent volume, but outside the synced vault data.
    stateFile: (process.env.OBSIDIAN_VAULT_PATH || "/vault") + "/apple-music.json",
  },
  obsidian: {
    vaultPath: process.env.OBSIDIAN_VAULT_PATH || "/vault",
    vaultDataPath: process.env.OBSIDIAN_VAULT_PATH
      ? process.env.OBSIDIAN_VAULT_PATH + "/data"
      : "/vault/data",
    cvNote: process.env.OBSIDIAN_CV_NOTE!,
  },
  calendars: Object.entries(process.env)
    .filter(([k]) => k.startsWith("CALENDAR_"))
    .map(([_, v]) => v!),
  tripit: {
    consumerKey: process.env.TRIPIT_CONSUMER_KEY!,
    consumerSecret: process.env.TRIPIT_CONSUMER_SECRET!,
    requestToken: process.env.TRIPIT_REQUEST_TOKEN,
    requestTokenSecret: process.env.TRIPIT_REQUEST_TOKEN_SECRET,
    accessToken: process.env.TRIPIT_ACCESS_TOKEN,
    accessTokenSecret: process.env.TRIPIT_ACCESS_TOKEN_SECRET,
  },
  zotero: {
    // Optional; the Zotero datasource is skipped if either is unset.
    apiKey: process.env.ZOTERO_API_KEY,
    userId: process.env.ZOTERO_USER_ID,
  },
  omnifocus: {
    // Optional; the OmniFocus tools are unavailable if either is unset.
    username: process.env.OMNIFOCUS_USERNAME,
    password: process.env.OMNIFOCUS_PASSWORD,
    // Defaults to the account password, which is OmniFocus's default.
    passphrase: process.env.OMNIFOCUS_PASSPHRASE,
    timezone: process.env.OMNIFOCUS_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
    clientName: process.env.OMNIFOCUS_CLIENT_NAME || "svc.tyler.vc",
  },
  wisprFlow: {
    mcpUrl: process.env.WISPR_FLOW_MCP_URL || "https://api.wisprflow.ai/connect/mcp",
    // OAuth registration and tokens. On the persistent volume, but outside the synced vault data.
    stateFile: (process.env.OBSIDIAN_VAULT_PATH || "/vault") + "/wispr-oauth.json",
  },
  openRouter: {
    apiKey: process.env.OPENROUTER_KEY!,
  },
  texServer: process.env.TEX_SERVER,
};
