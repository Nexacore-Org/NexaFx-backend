const mockRedisQuit = jest.fn().mockResolvedValue('OK');
const mockRedisInstance = {
  status: 'ready',
  on: jest.fn(),
  quit: mockRedisQuit,
  get: jest.fn().mockResolvedValue(null),
  set: jest.fn().mockResolvedValue('OK'),
  del: jest.fn().mockResolvedValue(1),
  keys: jest.fn().mockResolvedValue([]),
  connect: jest.fn().mockResolvedValue(undefined),
};

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => mockRedisInstance),
}));

const mockWorkerClose = jest.fn().mockResolvedValue(undefined);
const mockQueueClose = jest.fn().mockResolvedValue(undefined);

jest.mock('bullmq', () => {
  const actual = jest.requireActual<typeof import('bullmq')>('bullmq');
  return {
    ...actual,
    Queue: jest.fn().mockImplementation((name: string) => ({
      name,
      opts: { connection: { host: 'localhost', port: 6379 } },
      close: mockQueueClose,
      disconnect: jest.fn().mockResolvedValue(undefined),
    })),
    Worker: jest.fn().mockImplementation(() => ({
      on: jest.fn(),
      close: mockWorkerClose,
    })),
  };
});

import { BullModule, Processor, WorkerHost } from '@nestjs/bullmq';
import { INestApplication, Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Job } from 'bullmq';
import { RedisService as CommonRedisService } from './common/services/redis.service';
import { REDIS_CLIENT } from './modules/redis/redis.constants';
import { RedisService as ModulesRedisService } from './modules/redis/redis.service';
import { createMockRedisClient } from '../test/mocks/factories';

@Processor('shutdown-test-queue')
class TestShutdownProcessor extends WorkerHost {
  async process(_job: Job): Promise<void> {
    return Promise.resolve();
  }
}

describe('Graceful shutdown & shutdown hooks', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisInstance.status = 'ready';
  });

  describe('main.ts bootstrap', () => {
    it('enables NestJS shutdown hooks before listening', async () => {
      const enableShutdownHooks = jest.fn();
      const listen = jest.fn().mockResolvedValue(undefined);
      const get = jest.fn((token: unknown) => {
        if (typeof token === 'function' && token.name === 'ConfigService') {
          return {
            get: (key: string) => {
              if (key === 'PORT') return 3000;
              if (key === 'NODE_ENV') return 'test';
              return undefined;
            },
          };
        }
        return undefined;
      });

      const mockApp = {
        enableShutdownHooks,
        listen,
        get,
      };

      const create = jest.fn().mockResolvedValue(mockApp);
      const configureApp = jest.fn();

      jest.isolateModules(() => {
        jest.doMock('@nestjs/core', () => ({ NestFactory: { create } }));
        jest.doMock('./app.module', () => ({
          AppModule: class MockAppModule {},
        }));
        jest.doMock('./configure-app', () => ({ configureApp }));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./main');
      });

      await new Promise((resolve) => setImmediate(resolve));

      expect(create).toHaveBeenCalledTimes(1);
      expect(enableShutdownHooks).toHaveBeenCalledTimes(1);
      expect(configureApp).toHaveBeenCalledWith(mockApp);
      expect(listen).toHaveBeenCalledWith(3000);
      expect(enableShutdownHooks.mock.invocationCallOrder[0]).toBeLessThan(
        listen.mock.invocationCallOrder[0],
      );
    });
  });

  describe('Nest application lifecycle teardown', () => {
    let app: INestApplication;
    let modulesRedisClient: ReturnType<typeof createMockRedisClient>;
    let registeredSigtermListener:
      ((signal: NodeJS.Signals) => void) | undefined;

    beforeEach(async () => {
      modulesRedisClient = createMockRedisClient();

      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            load: [
              () => ({
                NODE_ENV: 'test',
                REDIS_URL: 'redis://localhost:6379',
              }),
            ],
          }),
          BullModule.forRoot({
            connection: { host: 'localhost', port: 6379 },
          }),
          BullModule.registerQueue({ name: 'shutdown-test-queue' }),
        ],
        providers: [
          CommonRedisService,
          { provide: REDIS_CLIENT, useValue: modulesRedisClient },
          ModulesRedisService,
          TestShutdownProcessor,
        ],
      }).compile();

      app = moduleRef.createNestApplication();
      const beforeListeners = new Set(process.listeners('SIGTERM'));
      app.enableShutdownHooks();
      const afterListeners = process.listeners('SIGTERM');
      registeredSigtermListener = afterListeners.find(
        (listener) => !beforeListeners.has(listener),
      ) as ((signal: NodeJS.Signals) => void) | undefined;
      await app.init();
    });

    afterEach(async () => {
      await app.close().catch(() => undefined);
    });

    it('app.close() quits both Redis clients and closes BullMQ queues and workers', async () => {
      const logSpy = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);

      await app.close();

      expect(mockRedisQuit).toHaveBeenCalledTimes(1);
      expect(modulesRedisClient.quit).toHaveBeenCalledTimes(1);
      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(mockQueueClose).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(
        'onModuleDestroy: closing Redis connection',
      );

      logSpy.mockRestore();
    });

    it('SIGTERM triggers logged onModuleDestroy and closes Redis and BullMQ workers cleanly', async () => {
      expect(registeredSigtermListener).toBeDefined();

      const logSpy = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);
      const killSpy = jest
        .spyOn(process, 'kill')
        .mockImplementation(() => true);

      try {
        await (
          registeredSigtermListener as unknown as (
            signal: NodeJS.Signals,
          ) => Promise<void>
        )('SIGTERM');

        expect(logSpy).toHaveBeenCalledWith(
          'onModuleDestroy: closing Redis connection',
        );
        expect(mockRedisQuit).toHaveBeenCalledTimes(1);
        expect(modulesRedisClient.quit).toHaveBeenCalledTimes(1);
        expect(mockWorkerClose).toHaveBeenCalledTimes(1);
        expect(mockQueueClose).toHaveBeenCalledTimes(1);
        expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGTERM');
        expect(process.listeners('SIGTERM')).not.toContain(
          registeredSigtermListener,
        );
      } finally {
        killSpy.mockRestore();
        logSpy.mockRestore();
      }
    });
  });
});
