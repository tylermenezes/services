import Express from 'express';
import config from '@/config';
import debug from 'debug';
import routes from './routes';
import { attachNoteSockets } from './routes/noteSockets';

const DEBUG = debug('services:server');

const express = Express();

// Behind Fly's proxy, so the client's address is the last one it forwards.
express.set('trust proxy', 1);

export async function startServer() {
  // Register all routes
  express.use(routes);
  
  const server = express
    .listen(
      config.app.port,
      () => DEBUG(`Listening on http://0.0.0.0:${config.app.port}`)
    );
  attachNoteSockets(server);
}