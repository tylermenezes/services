import config from "@/config";
import { v9 as Todoist } from "todoist";

import { Obsidian } from "./Obsidian";
import { TripIt } from "./TripIt";
import { DAVClient } from "tsdav";
import { Timeshifter } from "./Timeshifter";
import { Zotero } from "./Zotero";
import { OmniFocus } from "./OmniFocus";
import { WisprFlow } from "./WisprFlow";
import { AppleMusic } from "./AppleMusic";

export * from "./TripIt";
export * from "./Obsidian";
export * from "./Zotero";
export * from "./OmniFocus";
export * from "./WisprFlow";
export * from "./AppleMusic";

// Reads nothing until authorized at /music/connect.
export const appleMusic =
  config.appleMusic.teamId && config.appleMusic.keyId && config.appleMusic.privateKey
    ? new AppleMusic(
        config.appleMusic.teamId,
        config.appleMusic.keyId,
        config.appleMusic.privateKey,
        config.appleMusic.stateFile,
      )
    : null;

export const tripit = new TripIt(
  config.tripit.consumerKey,
  config.tripit.consumerSecret,
);

export const obsidian = new Obsidian();

export const zotero =
  config.zotero.apiKey && config.zotero.userId
    ? new Zotero(config.zotero.apiKey, config.zotero.userId)
    : null;

export const omnifocus =
  config.omnifocus.username && config.omnifocus.password
    ? new OmniFocus({
        username: config.omnifocus.username,
        password: config.omnifocus.password,
        passphrase: config.omnifocus.passphrase,
        zone: config.omnifocus.timezone,
        clientName: config.omnifocus.clientName,
      })
    : null;

// Does nothing until authorized at /wispr/connect.
export const wisprFlow = new WisprFlow(
  config.wisprFlow.mcpUrl,
  config.wisprFlow.stateFile,
  `${config.app.publicUrl}/wispr/callback`,
);

export const todoist = Todoist(config.todoist.apiKey);

export const timeshifter = new Timeshifter(
  config.timeshifter.email,
  config.timeshifter.password,
  config.timeshifter.token,
);

export const contacts = {
  apple: new DAVClient({
    serverUrl: "https://contacts.icloud.com",
    credentials: {
      username: config.apple.username,
      password: config.apple.appPassword,
    },
    authMethod: "Basic",
    defaultAccountType: "carddav",
  }),
  codeday: new DAVClient({
    serverUrl: "https://apidata.googleusercontent.com/caldav/v2/",
    credentials: {
      username: config.google.username,
      password: config.google.appPassword,
    },
    authMethod: "Basic",
    defaultAccountType: "carddav",
  }),
};
