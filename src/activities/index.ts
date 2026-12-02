import debug from 'debug';
import { scheduleObsidianDaily } from "./obsidianDaily/index";
import { timeshifterSync } from './timeshifterSync';
import { scheduleIgnite } from "./ignite";
import { zoteroNotes } from "./zoteroNotes";

const DEBUG = debug('services:activities');

function pokemonActivity(fn: Function) {
  try { fn() }
  catch(ex){ DEBUG(ex); }
}

export function scheduleActivities() {
  pokemonActivity(timeshifterSync);
  pokemonActivity(scheduleObsidianDaily);
  pokemonActivity(scheduleIgnite);
  pokemonActivity(zoteroNotes);
}