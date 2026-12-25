import type { IncomingMessage, ServerResponse } from 'node:http';
import { createTomatoApp, type TomatoApp } from '../src/app.js';

let appPromise: Promise<TomatoApp> | null = null;

async function getApp(): Promise<TomatoApp> {
  if (!appPromise) {
    appPromise = createTomatoApp().then((tomato) => {
      tomato.dispatchWorker.start();
      return tomato;
    });
  }
  return appPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const tomato = await getApp();
  tomato.app(req as Parameters<TomatoApp['app']>[0], res as Parameters<TomatoApp['app']>[1]);
}
