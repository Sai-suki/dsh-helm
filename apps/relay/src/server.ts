import { createRelayApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = createRelayApp({ config });

  const stop = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down relay');
    try {
      await app.close();
    } finally {
      app.closeDatabase();
    }
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void stop(signal).then(
        () => process.exit(0),
        (error: unknown) => {
          app.log.error({ err: { name: error instanceof Error ? error.name : 'Error' } }, 'shutdown failed');
          process.exit(1);
        },
      );
    });
  }

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    app.log.error({ err: { name: error instanceof Error ? error.name : 'Error' } }, 'failed to start relay');
    await app.close().catch(() => undefined);
    process.exitCode = 1;
  }
}

void main();
