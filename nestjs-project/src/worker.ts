import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module';

async function bootstrap(): Promise<void> {
  const logger = new Logger('WorkerBootstrap');
  const app = await NestFactory.createApplicationContext(WorkerModule);
  logger.log('Video worker application context initialized');

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log(`Received ${signal}, shutting down worker...`);
    void app
      .close()
      .then(() => {
        logger.log('Worker shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error(
          `Worker shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

bootstrap().catch((error: unknown) => {
  const logger = new Logger('WorkerBootstrap');
  logger.error(
    `Failed to start worker: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
