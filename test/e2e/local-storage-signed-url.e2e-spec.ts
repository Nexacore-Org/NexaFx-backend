import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Module } from '@nestjs/common';
import * as request from 'supertest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { join } from 'path';
import { Request, Response, NextFunction } from 'express';
import { LocalStorageSignatureMiddleware } from '../../src/modules/storage/local-storage-signature.middleware';

@Module({})
class EmptyModule {}

describe('Local storage signed URL serving (e2e)', () => {
  let app: INestApplication;
  const secret = 'test-local-storage-signing-secret';
  const key = 'test/kyc/secret.txt';
  const uploadsRoot = join(process.cwd(), 'uploads');
  const filePath = join(uploadsRoot, ...key.split('/'));
  const originalSecret = process.env.STORAGE_LOCAL_SIGNING_SECRET;
  const originalDriver = process.env.STORAGE_DRIVER;

  const sign = (k: string, expires: number) =>
    crypto.createHmac('sha256', secret).update(`${k}:${expires}`).digest('hex');

  beforeAll(async () => {
    process.env.STORAGE_LOCAL_SIGNING_SECRET = secret;
    process.env.STORAGE_DRIVER = 'local';

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'secret');

    const nestApp = await NestFactory.create<NestExpressApplication>(EmptyModule, {
      logger: false,
    });

    // Same ordering as configureApp: signature guard BEFORE static assets.
    const localStorageSignature = new LocalStorageSignatureMiddleware();
    nestApp.use((req: Request, res: Response, next: NextFunction) => {
      try {
        localStorageSignature.use(req, res, next);
      } catch (error) {
        next(error);
      }
    });
    nestApp.useStaticAssets(join(process.cwd(), 'uploads'), {
      prefix: '/uploads',
      setHeaders: (response: Response) => {
        response.setHeader('Content-Disposition', 'attachment');
        response.setHeader('X-Content-Type-Options', 'nosniff');
      },
    });

    // Minimal error handler to map HttpExceptions like Nest would.
    nestApp.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
      const status = err?.status || err?.statusCode || 500;
      res.status(status).json({ statusCode: status, message: err?.message || 'Internal server error' });
    });

    await nestApp.init();
    app = nestApp;
  });

  afterAll(async () => {
    if (app) await app.close();
    try {
      fs.unlinkSync(filePath);
    } catch {}
    if (originalSecret === undefined) delete process.env.STORAGE_LOCAL_SIGNING_SECRET;
    else process.env.STORAGE_LOCAL_SIGNING_SECRET = originalSecret;
    if (originalDriver === undefined) delete process.env.STORAGE_DRIVER;
    else process.env.STORAGE_DRIVER = originalDriver;
  });

  it('rejects unsigned requests with 403', async () => {
    await request(app.getHttpServer()).get(`/uploads/${key}`).expect(403);
  });

  it('rejects expired signed requests with 410', async () => {
    const expires = Math.floor(Date.now() / 1000) - 10;
    const signature = sign(key, expires);
    await request(app.getHttpServer())
      .get(`/uploads/${key}`)
      .query({ expires, signature })
      .expect(410);
  });

  it('serves the file for a valid unexpired signature', async () => {
    const expires = Math.floor(Date.now() / 1000) + 60;
    const signature = sign(key, expires);
    const res = await request(app.getHttpServer())
      .get(`/uploads/${key}`)
      .query({ expires, signature })
      .expect(200);

    expect(res.text).toBe('secret');
    expect(res.headers['content-disposition']).toBe('attachment');
  });
});