jest.mock('bcrypt', () => ({
  hash: jest.fn(),
  compare: jest.fn(),
}));

jest.mock('../webhooks/services/webhook.service', () => ({
  WebhookService: class WebhookService {},
}));

jest.mock('../transactions/services/transaction.service', () => ({
  TransactionsService: class TransactionsService {},
}));

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AnalyticsService } from '../analytics/analytics.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { BalanceService } from '../balances/balance.service';
import { StellarService } from '../blockchain/stellar/stellar.service';
import { IdempotencyRecord } from '../common/entities/idempotency-record.entity';
import { RedisService } from '../common/services/redis.service';
import { CurrencyPairService } from '../currencies/services/currency-pair.service';
import { ProposalService } from '../dao/services/proposal.service';
import { LedgerVerificationService } from '../ledger/services/ledger-verification.service';
import { LoansService } from '../loans/loans.service';
import { AmlService } from '../modules/compliance/aml.service';
import { TAX_QUEUE } from '../modules/queues/queue.constants';
import { Notification } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { RateAlertsService } from '../rate-alerts/rate-alerts.service';
import { SanctionsService } from '../sanctions/sanctions.service';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../transactions/entities/transaction.entity';
import { TransactionsService } from '../transactions/services/transaction.service';
import { DataRequest } from '../users/entities/data-request.entity';
import { AccountDeletionService } from '../users/services/account-deletion.service';
import { UsersService } from '../users/users.service';
import { VaultsService } from '../vaults/vaults.service';
import { WebhookService } from '../webhooks/services/webhook.service';
import { ScheduledJobsService } from './scheduled-jobs.service';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ScheduledJobsService graceful shutdown', () => {
  let moduleRef: TestingModule;
  let service: ScheduledJobsService;
  let schedulerRegistry: SchedulerRegistry;
  let graceMs: number;

  const mockTransactionRepository = {
    find: jest.fn(),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn().mockImplementation((tx) => Promise.resolve(tx)),
    createQueryBuilder: jest.fn(),
  };

  const mockNotificationRepository = {
    find: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  const mockStellarService = {
    verifyTransaction: jest.fn(),
  };

  const mockUsersService = {
    syncWalletBalanceSnapshots: jest.fn().mockResolvedValue({
      processed: 0,
      updated: 0,
      failed: 0,
    }),
  };

  beforeEach(async () => {
    graceMs = 500;
    jest.clearAllMocks();

    moduleRef = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot()],
      providers: [
        ScheduledJobsService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) =>
              key === 'CRON_SHUTDOWN_GRACE_MS' ? graceMs : undefined,
            ),
          },
        },
        {
          provide: getRepositoryToken(Transaction),
          useValue: mockTransactionRepository,
        },
        {
          provide: getRepositoryToken(Notification),
          useValue: mockNotificationRepository,
        },
        {
          provide: getRepositoryToken(DataRequest),
          useValue: {
            find: jest.fn(),
            findOne: jest.fn(),
            save: jest.fn(),
            createQueryBuilder: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(IdempotencyRecord),
          useValue: {
            find: jest.fn(),
            createQueryBuilder: jest.fn(),
          },
        },
        { provide: TransactionsService, useValue: {} },
        { provide: StellarService, useValue: mockStellarService },
        {
          provide: NotificationsService,
          useValue: { dispatch: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: UsersService, useValue: mockUsersService },
        {
          provide: RateAlertsService,
          useValue: { checkAndTriggerAlerts: jest.fn() },
        },
        {
          provide: LedgerVerificationService,
          useValue: { verify: jest.fn() },
        },
        {
          provide: WebhookService,
          useValue: { dispatch: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: DataSource,
          useValue: {
            manager: { query: jest.fn(), createQueryBuilder: jest.fn() },
          },
        },
        {
          provide: CurrencyPairService,
          useValue: { autoResumePairs: jest.fn() },
        },
        {
          provide: ProposalService,
          useValue: { finalizeExpiredProposals: jest.fn() },
        },
        {
          provide: AuditLogsService,
          useValue: { processScheduledExports: jest.fn() },
        },
        {
          provide: RedisService,
          useValue: { del: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: AnalyticsService, useValue: {} },
        { provide: SanctionsService, useValue: {} },
        { provide: LoansService, useValue: {} },
        { provide: AccountDeletionService, useValue: {} },
        {
          provide: AmlService,
          useValue: { enqueue: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: VaultsService, useValue: {} },
        {
          provide: getQueueToken(TAX_QUEUE),
          useValue: { add: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: BalanceService,
          useValue: { applyDelta: jest.fn().mockResolvedValue('0') },
        },
      ],
    }).compile();

    await moduleRef.init();
    service = moduleRef.get(ScheduledJobsService);
    schedulerRegistry = moduleRef.get(SchedulerRegistry);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  it('stops registered cron jobs and skips new runs once shutdown begins', async () => {
    const cronJobs = Array.from(schedulerRegistry.getCronJobs().values());
    expect(cronJobs.length).toBeGreaterThan(0);
    const stopSpies = cronJobs.map((job) => jest.spyOn(job, 'stop'));

    await service.onApplicationShutdown('SIGTERM');

    for (const spy of stopSpies) {
      expect(spy).toHaveBeenCalled();
    }

    await service.syncWalletBalances();
    expect(mockUsersService.syncWalletBalanceSnapshots).not.toHaveBeenCalled();
  });

  it('waits for in-flight cron jobs to finish before onApplicationShutdown resolves', async () => {
    const syncGate = createDeferred<void>();
    mockUsersService.syncWalletBalanceSnapshots.mockImplementationOnce(
      async () => {
        await syncGate.promise;
        return { processed: 1, updated: 1, failed: 0 };
      },
    );

    const runningJob = service.syncWalletBalances();
    await Promise.resolve();

    let shutdownResolved = false;
    const shutdownPromise = service
      .onApplicationShutdown('SIGTERM')
      .then(() => {
        shutdownResolved = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shutdownResolved).toBe(false);

    syncGate.resolve();
    await runningJob;
    await shutdownPromise;

    expect(shutdownResolved).toBe(true);
  });

  it('releases remaining transaction locks if shutdown starts mid-reconciliation', async () => {
    const firstTxGate = createDeferred<{ status: string }>();
    const pendingTxs = [
      {
        id: 'tx-1',
        userId: 'user-1',
        type: TransactionType.DEPOSIT,
        amount: '100',
        currency: 'USD',
        txHash: 'hash-1',
        status: TransactionStatus.PENDING,
      },
      {
        id: 'tx-2',
        userId: 'user-2',
        type: TransactionType.DEPOSIT,
        amount: '200',
        currency: 'USD',
        txHash: 'hash-2',
        status: TransactionStatus.PENDING,
      },
    ];

    const claimQueryBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 2 }),
    };

    mockTransactionRepository.createQueryBuilder.mockReturnValue(
      claimQueryBuilder,
    );
    mockTransactionRepository.find.mockResolvedValue(pendingTxs);
    mockStellarService.verifyTransaction.mockImplementationOnce(
      () => firstTxGate.promise,
    );

    const reconcilePromise = service.reconcilePendingTransactions();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const shutdownPromise = service.onApplicationShutdown('SIGTERM');
    firstTxGate.resolve({ status: 'PENDING' });

    await reconcilePromise;
    await shutdownPromise;

    expect(mockStellarService.verifyTransaction).toHaveBeenCalledTimes(1);
    expect(mockStellarService.verifyTransaction).toHaveBeenCalledWith('hash-1');
    expect(mockTransactionRepository.update).toHaveBeenCalledWith('tx-1', {
      processingLockedAt: null,
      processingLockedBy: null,
    });
    expect(mockTransactionRepository.update).toHaveBeenCalledWith('tx-2', {
      processingLockedAt: null,
      processingLockedBy: null,
    });
  });

  it('resolves after grace timeout and logs warning when an in-flight job exceeds CRON_SHUTDOWN_GRACE_MS', async () => {
    graceMs = 40;
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const stuckGate = createDeferred<void>();
    mockUsersService.syncWalletBalanceSnapshots.mockImplementationOnce(
      async () => {
        await stuckGate.promise;
        return { processed: 0, updated: 0, failed: 0 };
      },
    );

    const runningJob = service.syncWalletBalances();
    await Promise.resolve();

    await service.onApplicationShutdown('SIGTERM');

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Shutdown grace timeout (40ms) reached'),
    );

    stuckGate.resolve();
    await runningJob;
    warnSpy.mockRestore();
  });
});
