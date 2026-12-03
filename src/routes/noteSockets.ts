import type { Server, IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import debug from 'debug';
import { obsidian } from '@/clients';
import { LoadedNote, loadSharedNote, notePathFromToken, verifyNoteToken } from './notes';

const DEBUG = debug('services:routes:noteSockets');

// Live updates for shared notes, at the same URL as the markdown: ws(s)://<host>/notes/<token>.
//
// Messages to the client are JSON:
//   {"type":"note","markdown":"..."}         On connect, and whenever the note's public markdown changes.
//   {"type":"unavailable","status":401|404}  The note was unpublished or can't be read. The connection stays open, and
//                                            a "note" message follows if it comes back.
// The connection closes with code 4410 when the link expires. Invalid or expired links are refused with 403 or 410
// before the connection opens.

const PATH = /^\/notes\/([^/?#]+)$/;
const PING_INTERVAL_MS = 30_000; // Well under Fly's idle timeout
const DEBOUNCE_MS = 250; // Obsidian Sync often writes a file several times in a row
const CLOSE_EXPIRED = 4410;

interface Watcher {
  sockets: Set<WebSocket>;
  last: string | null;
  timer: NodeJS.Timeout | null;
}

// Sockets by note path, so each change is rendered once however many people are watching.
const watchers = new Map<string, Watcher>();

function message(note: LoadedNote) {
  return JSON.stringify(
    note.status === 200 ? { type: 'note', markdown: note.markdown } : { type: 'unavailable', status: note.status },
  );
}

async function render(path: string): Promise<string> {
  try {
    return message(await loadSharedNote(path));
  } catch (ex) {
    DEBUG(ex);
    return message({ status: 404 });
  }
}

async function broadcast(path: string) {
  const watcher = watchers.get(path);
  if (!watcher) return;
  const msg = await render(path);
  if (msg === watcher.last) return;
  watcher.last = msg;
  for (const ws of watcher.sockets) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
}

obsidian.onFileChanged((path) => {
  const watcher = watchers.get(path);
  if (!watcher) return;
  if (watcher.timer) clearTimeout(watcher.timer);
  watcher.timer = setTimeout(() => {
    watcher.timer = null;
    broadcast(path).catch(DEBUG);
  }, DEBOUNCE_MS);
});

function refuse(socket: Duplex, status: number, reason: string) {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

async function watch(ws: WebSocket, path: string, exp: number) {
  let watcher = watchers.get(path);
  if (!watcher) {
    watcher = { sockets: new Set(), last: null, timer: null };
    watchers.set(path, watcher);
  }
  watcher.sockets.add(ws);

  let alive = true;
  ws.on('pong', () => { alive = true; });
  const ping = setInterval(() => {
    if (exp <= Date.now() / 1000) {
      ws.close(CLOSE_EXPIRED, 'Link expired');
    } else if (!alive) {
      ws.terminate();
    } else {
      alive = false;
      ws.ping();
    }
  }, PING_INTERVAL_MS);

  ws.on('close', () => {
    clearInterval(ping);
    watcher.sockets.delete(ws);
    if (watcher.sockets.size === 0) {
      if (watcher.timer) clearTimeout(watcher.timer);
      watchers.delete(path);
    }
  });
  ws.on('error', DEBUG);

  // Every new socket gets the current note, even if it's the same as what others were last sent.
  const msg = await render(path);
  watcher.last = msg;
  if (ws.readyState === WebSocket.OPEN) ws.send(msg);
}

/** Accepts websocket connections for live shared notes on the given server. Other upgrade requests are refused. */
export function attachNoteSockets(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const match = (req.url || '').split('?')[0].match(PATH);
    if (!match) {
      refuse(socket, 404, 'Not Found');
      return;
    }
    const result = verifyNoteToken(match[1]);
    if (result === 'expired') {
      refuse(socket, 410, 'Gone');
      return;
    }
    let path: string;
    try {
      if (result === 'invalid') throw new Error('Invalid token');
      path = notePathFromToken(result.path);
    } catch {
      refuse(socket, 403, 'Forbidden');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      watch(ws, path, result.exp).catch((ex) => {
        DEBUG(ex);
        ws.close(1011);
      });
    });
  });
}
