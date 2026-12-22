import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';

/** Shared by main.ts and the end-to-end tests, so both run the same app. */
export function configureApp(app: NestExpressApplication) {
  // Couriers push status updates in batches; the default limit is 100 KB.
  app.useBodyParser('json', { limit: '2mb' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
}
