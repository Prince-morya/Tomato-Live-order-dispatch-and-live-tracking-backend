import { createTomatoApp } from './app.js';

async function main() {
  const tomato = await createTomatoApp();
  const port = await tomato.start();

  console.log(
    `[tomato-live] Listening on http://localhost:${port} (storage=${tomato.dataStore.mode}, geo=${tomato.locationStore.mode}, queue=${tomato.queue.mode}, eval_hooks=${tomato.config.ENABLE_EVAL_HOOKS})`,
  );
  console.log(`[tomato-live] OpenAPI docs: http://localhost:${port}/docs`);

  const shutdown = async (signal: string) => {
    console.log(`[tomato-live] Received ${signal}, shutting down gracefully...`);
    await tomato.stop();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[tomato-live] Fatal startup error:', err);
  process.exit(1);
});
