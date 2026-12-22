import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  configureApp(app);
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  new Logger('Bootstrap').log(`courier-hub listening on :${port}`);
  if (!process.env.ENCRYPTION_KEY) new Logger('Bootstrap').warn('ENCRYPTION_KEY is not set — using an insecure dev key. Set a random 64-hex-char key in production.');
}
bootstrap();
