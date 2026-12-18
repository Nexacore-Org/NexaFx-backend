import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import axios from 'axios';
import * as dns from 'dns';
import { WebhookService, buildWebhookSignature, isBlockedAddress, createSsrfSafeAgent, toSafeWebhookSnapshot } from './webhook.service';
import { WebhookEndpoint } from '../entities/webhook-endpoint.entity';
import { WebhookDelivery } from '../entities/webhook-delivery.entity';
import { AuditLogsService } from '../../audit-logs/audit-logs.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('WebhookService', () => {
  let service: WebhookService;
  let endpointRepo: any;
  let deliveryRepo: any;
  let webhookQueue: any;

  beforeEach(async () => {
    endpointRepo = {
      create: jest.fn().mockImplementation((dto) => dto),
      save: jest
        .fn()
        .mockImplementation((entity) =>
          Promise.resolve({ id: 'endpoint-id', ...entity }),
        ),
      find: jest.fn(),
      findOne: jest.fn(),
      delete: jest.fn(),
    };

    deliveryRepo = {
      create: jest.fn().mockImplementation((dto) => ({ id: 'delivery-id', ...dto })),
      save: jest
        .fn()
        .mockImplementation((entity) =>
          Promise.resolve({ id: entity.id ?? 'delivery-id', ...entity }),
        ),
      find: jest.fn(),
      findOne: jest.fn(),
    };

    webhookQueue = { add: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookService,
        { provide: getRepositoryToken(WebhookEndpoint), useValue: endpointRepo },
        { provide: getRepositoryToken(WebhookDelivery), useValue: deliveryRepo },
        { provide: 'BullQueue_webhook-queue', useValue: webhookQueue },
        { provide: AuditLogsService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();

    service = module.get<WebhookService>(WebhookService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createEndpoint', () => {
    it('should reject HTTP urls', async () => {
      await expect(
        service.createEndpoint('user1', 'http://test.com', ['*']),
      ).rejects.toThrow(BadRequestException);
    });

    it('should create endpoint for valid HTTPS url', async () => {
      const endpoint = await service.createEndpoint('user1', 'https://test.com', ['*']);
      expect(endpoint.url).toBe('https://test.com');
      expect(endpoint.secret).toBeDefined();
    });

    it('should leave preferredSchemaVersion to the column default', async () => {
      await service.createEndpoint('user1', 'https://test.com', ['*']);
      expect(endpointRepo.create.mock.calls[0][0]).not.toHaveProperty('preferredSchemaVersion');
    });

    it('should accept an explicit supported schema version', async () => {
      const endpoint = await service.createEndpoint('user1', 'https://test.com', ['*'], '1.0');
      expect(endpoint.preferredSchemaVersion).toBe('1.0');
    });

    it('should reject an unsupported schema version', async () => {
      await expect(
        service.createEndpoint('user1', 'https://test.com', ['*'], '3.0'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('updateEndpoint', () => {
    it('should throw NotFoundException if endpoint not found', async () => {
      endpointRepo.findOne.mockResolvedValue(null);
      await expect(
        service.updateEndpoint('user1', 'endpoint1', { preferredSchemaVersion: '1.0' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should pin the endpoint to the requested schema version', async () => {
      endpointRepo.findOne.mockResolvedValue({
        id: '1',
        userId: 'user1',
        url: 'https://test.com',
        events: ['*'],
        preferredSchemaVersion: '2.0',
      });

      const updated = await service.updateEndpoint('user1', '1', { preferredSchemaVersion: '1.0' });

      expect(updated.preferredSchemaVersion).toBe('1.0');
      expect(endpointRepo.save).toHaveBeenCalled();
    });

    it('should reject an unsupported schema version', async () => {
      endpointRepo.findOne.mockResolvedValue({
        id: '1',
        userId: 'user1',
        url: 'https://test.com',
        events: ['*'],
        preferredSchemaVersion: '2.0',
      });

      await expect(
        service.updateEndpoint('user1', '1', { preferredSchemaVersion: '9.9' as any }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should re-validate a replacement url', async () => {
      endpointRepo.findOne.mockResolvedValue({
        id: '1',
        userId: 'user1',
        url: 'https://test.com',
        events: ['*'],
        preferredSchemaVersion: '2.0',
      });

      await expect(
        service.updateEndpoint('user1', '1', { url: 'http://insecure.com' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('dispatch', () => {
    it('stores eventType and enqueues only the deliveryId (no secret in job data)', async () => {
      endpointRepo.find.mockResolvedValue([
        {
          id: 'ep-1',
          url: 'https://test.com',
          events: ['*'],
          secret: 'test-secret',
          isActive: true,
          preferredSchemaVersion: '1.0',
        },
      ]);
      deliveryRepo.create.mockImplementation((dto: any) => ({ id: 'delivery-id', ...dto }));
      deliveryRepo.save.mockImplementation(async (entity: any) => ({ id: 'delivery-id', ...entity }));

      await service.dispatch('transaction.completed', { id: 'tx-1', amount: 100, user: { password: 'p' } }, 'user1');

      const created = deliveryRepo.create.mock.calls[0][0];
      expect(created.eventType).toBe('transaction.completed');
      expect(created.endpointId).toBe('ep-1');
      expect(created.status).toBeUndefined();
      expect(created.payload.eventId).toBeDefined();
      expect(created.payload.data.user).toBeUndefined();
      expect(created.payload.data.password).toBeUndefined();

      expect(webhookQueue.add).toHaveBeenCalledWith('deliver', { deliveryId: 'delivery-id' });
      const jobData = webhookQueue.add.mock.calls[0][1];
      expect(jobData.secret).toBeUndefined();
      expect(jobData.url).toBeUndefined();
      expect(jobData.payload).toBeUndefined();
    });
  });

  describe('processDeliveryJob', () => {
    const endpoint = {
      id: 'ep-1',
      userId: 'user-1',
      url: 'https://example.com/hook',
      secret: 'secret-123',
      events: ['transaction.completed'],
      isActive: true,
      preferredSchemaVersion: '1.0',
    };

    const delivery = {
      id: 'del-1',
      endpointId: 'ep-1',
      eventType: 'transaction.completed',
      payload: {
        eventId: 'evt-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        data: { id: 'tx-1', amount: 100, status: 'completed' },
      },
      responseStatus: null,
      responseBody: null,
      attemptCount: 0,
      nextRetryAt: null,
      deliveredAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };

    beforeEach(() => {
      mockedAxios.post.mockReset();
    });

    it('posts a signed body with timestamped HMAC headers', async () => {
      endpointRepo.findOne.mockResolvedValue({ ...endpoint });
      deliveryRepo.findOne.mockResolvedValue({ ...delivery });
      mockedAxios.post.mockResolvedValue({ status: 200, data: { ok: true } } as any);

      await service.processDeliveryJob('del-1');

      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      const [url, body, config] = mockedAxios.post.mock.calls[0] as any;
      expect(url).toBe(endpoint.url);
      expect(typeof body).toBe('string');

      const sent = JSON.parse(body);
      expect(sent.event).toBe('transaction.completed');
      expect(sent.schemaVersion).toBe('1.0');
      expect(sent.id).toBe('evt-1');

      const ts = config.headers['X-NexaFx-Timestamp'];
      const sig = config.headers['X-NexaFx-Signature'];
      expect(ts).toMatch(/^\d+$/);
      expect(sig).toBe(buildWebhookSignature(endpoint.secret, ts, body));
      expect(config.headers['X-NexaFx-Event']).toBe('transaction.completed');
      expect(config.headers['X-NexaFx-Delivery-Id']).toBe('del-1');
      expect(config.timeout).toBeGreaterThan(0);
      expect(config.httpAgent).toBeDefined();
      expect(config.httpsAgent).toBeDefined();
    });

    it('selects payload shape by endpoint preferredSchemaVersion', async () => {
      endpointRepo.findOne.mockResolvedValue({ ...endpoint, preferredSchemaVersion: '2.0' });
      deliveryRepo.findOne.mockResolvedValue({
        ...delivery,
        payload: {
          eventId: 'evt-1',
          timestamp: '2026-01-01T00:00:00.000Z',
          data: { id: 'tx-1', userId: 'user-1', amount: 100, currency: 'USD', status: 'COMPLETED', reference: 'ref' },
        },
      });
      mockedAxios.post.mockResolvedValue({ status: 200, data: 'ok' } as any);

      await service.processDeliveryJob('del-1');

      const [, body] = mockedAxios.post.mock.calls[0] as any;
      const sent = JSON.parse(body);
      expect(sent.schemaVersion).toBe('2.0');
      expect(sent.data.user).toBeUndefined();
      expect(sent.data.passwordHash).toBeUndefined();
    });

    it('persists response and marks delivered on 2xx', async () => {
      endpointRepo.findOne.mockResolvedValue({ ...endpoint });
      deliveryRepo.findOne.mockResolvedValue({ ...delivery });
      mockedAxios.post.mockResolvedValue({ status: 201, data: { ok: true } } as any);

      await service.processDeliveryJob('del-1');

      const saved = deliveryRepo.save.mock.calls[deliveryRepo.save.mock.calls.length - 1][0];
      expect(saved.responseStatus).toBe(201);
      expect(saved.deliveredAt).toBeInstanceOf(Date);
      expect(saved.attemptCount).toBe(1);
      expect(saved.nextRetryAt).toBeNull();
    });
  });
});

describe('webhook SSRF protection', () => {
  it('blocks private/loopback addresses', () => {
    expect(isBlockedAddress('127.0.0.1')).toBe(true);
    expect(isBlockedAddress('10.0.0.1')).toBe(true);
    expect(isBlockedAddress('192.168.1.10')).toBe(true);
    expect(isBlockedAddress('169.254.169.254')).toBe(true);
    expect(isBlockedAddress('::1')).toBe(true);
    expect(isBlockedAddress('fc00::1')).toBe(true);
  });

  it('allows public addresses', () => {
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('1.1.1.1')).toBe(false);
  });

  it('rejects blocked addresses at connect time via the SSRF-safe agent', async () => {
    const lookupFn = ((createSsrfSafeAgent() as any).https.options.lookup) as (
      hostname: string,
      options: any,
      callback: (err: any, address: string, family: number) => void,
    ) => void;

    const result = await new Promise<{ err: any; address?: string }>((resolve) => {
      const spy = jest.spyOn(dns, 'lookup').mockImplementation(((_hostname: any, _opts: any, cb: any) => {
        cb(null, [{ address: '127.0.0.1', family: 4 }]);
      }) as any);
      lookupFn('evil.example', {}, (err: any, address: string) => {
        spy.mockRestore();
        resolve({ err, address });
      });
    });

    expect(result.err).toBeTruthy();
    expect(String(result.err.message)).toMatch(/Blocked address/);
  });
});

describe('toSafeWebhookSnapshot', () => {
  it('strips relations and sensitive scalar fields', () => {
    const snapshot = toSafeWebhookSnapshot({
      id: 'tx-1',
      amount: 100,
      user: { passwordHash: 'secret' },
      passwordHash: 'secret',
      walletSecretKeyEncrypted: 'enc',
    });

    expect(snapshot).toEqual({ id: 'tx-1', amount: 100 });
  });
});