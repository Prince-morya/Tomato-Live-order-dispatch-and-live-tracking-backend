import { createTomatoApp } from '../dist/app.js';

let appPromise = null;

async function getApp() {
  if (!appPromise) {
    appPromise = createTomatoApp().catch((err) => {
      appPromise = null;
      console.error('[vercel] Failed to initialize Tomato Live app:', err);
      throw err;
    });
  }
  return appPromise;
}

export default async function handler(req, res) {
  try {
    const tomato = await getApp();
    return tomato.app(req, res);
  } catch (err) {
    console.error('[vercel] Request handler error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Server failed to initialize',
          },
        }),
      );
    }
  }
}
