import * as dotenv from 'dotenv';
dotenv.config();

import { createApp }  from './app';
import { connectDB }  from './config/database';
import { logger }     from './utils/logger';
import db             from './config/database';

const PORT = Number(process.env.PORT ?? 3000);

async function start(): Promise<void> {
  await connectDB();

  const app    = createApp();
  const server = app.listen(PORT, () => {
    logger.info('server', 'server.started', { port: PORT, env: process.env.NODE_ENV ?? 'development' });
    console.log('\n  ┌─────────────────────────────────────────────┐');
    console.log(`  │  clearledger-gateway running                │`);
    console.log(`  │  Gateway   →  http://localhost:${PORT}          │`);
    console.log(`  │  Dashboard →  http://localhost:${PORT}/index.html│`);
    console.log(`  │  Health    →  http://localhost:${PORT}/health    │`);
    console.log('  └─────────────────────────────────────────────┘\n');
  });

  function shutdown(signal: string) {
    logger.info('server', 'server.shutting_down', { signal });
    server.close(async () => {
      await db.destroy();
      logger.info('server', 'server.stopped');
      process.exit(0);
    });
    setTimeout(() => { logger.error('server', 'server.force_exit'); process.exit(1); }, 10_000);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('uncaughtException',  (err) => { logger.error('server', 'uncaught_exception', err); process.exit(1); });
  process.on('unhandledRejection', (r)   => { logger.error('server', 'unhandled_rejection', r as Error); process.exit(1); });
}

start().catch((err: Error) => {
  logger.error('server', 'startup_failed', err);
  process.exit(1);
});
