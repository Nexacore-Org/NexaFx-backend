import {
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  OnApplicationShutdown,
  Optional,
  Scope,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression, SchedulerRegistry } from '@nestjs/schedule';
import { Repository } from 'typeorm';
import Decimal from 'decimal.js';
import { BalanceService } from '../balances/balance.service';
import * as os from 'os';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../transactions/entities/transaction.entity';
import { LoansService } from '../loans/loans.service';
import { TransactionsService } from '../transactions/services/transaction.service';
import { StellarService } from '../blockchain/stellar/stellar.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../users/users.service';
import { AccountDeletionService } from '../users/services/account-deletion.service';
import { CurrencyPairService } from '../currencies/services/currency-pair.service';
import { LedgerVerificationService } from '../ledger/services/ledger-verification.service';
import {
  NotificationType,
  Notification,
} from '../notifications/entities/notification.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { RateAlertsService } from '../rate-alerts/rate-alerts.service';
import { WebhookService } from '../webhooks/services/webhook.service';
import { ProposalService } from '../dao/services/proposal.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { IdempotencyRecord } from '../common/entities/idempotency-record.entity';
import { DataRequest } from '../users/entities/data-request.entity';
import { AmlService } from '../modules/compliance/aml.service';
import { RedisService } from '../common/services/redis.service';
import { DataSource } from 'typeorm';
import { AnalyticsService } from '../analytics/analytics.service';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { TAX_QUEUE } from '../modules/queues/queue.constants';
import { SanctionsService } from '../sanctions/sanctions.service';
import { VaultsService } from '../vaults/vaults.service';

@Injectable({ scope: Scope.DEFAULT })
export class ScheduledJobsService
  implements BeforeApplicationShutdown, OnApplicationShutdown
{
  private static readonly DEFAULT_SHUTDOWN_GRACE_TIMEOUT_MS = 25_000;

  private readonly logger = new Logger(ScheduledJobsService.name);
  private readonly LOCK_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
  private readonly instanceId: string;
  private processingTransactionIds = new Set<string>();
  private readonly inFlightJobs = new Set<Promise<void>>();
  private isShuttingDown = false;

  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(Notification)
    private readonly notificationRepository: Repository<Notification>,
    @InjectRepository(DataRequest)
    private readonly dataRequestRepository: Repository<DataRequest>,
    @InjectRepository(IdempotencyRecord)
    private readonly idempotencyRepository: Repository<IdempotencyRecord>,
    private readonly transactionsService: TransactionsService,
    private readonly stellarService: StellarService,
    private readonly notificationsService: NotificationsService,
    private readonly usersService: UsersService,
    private readonly accountDeletionService: AccountDeletionService,
    private readonly rateAlertsService: RateAlertsService,
    private readonly webhookService: WebhookService,
    private readonly dataSource: DataSource,
    private readonly currencyPairService: CurrencyPairService,
    private readonly proposalService: ProposalService,
    private readonly auditLogsService: AuditLogsService,
    private readonly ledgerVerificationService: LedgerVerificationService,
    private readonly amlService: AmlService,
    private readonly analyticsService: AnalyticsService,
    private readonly redisService: RedisService,
    @InjectQueue(TAX_QUEUE)
    private readonly taxQueue: Queue,
    private readonly sanctionsService: SanctionsService,
    private readonly loansService: LoansService,
    private readonly vaultsService: VaultsService,
    private readonly balanceService: BalanceService,
    @Optional() private readonly schedulerRegistry?: SchedulerRegistry,
    @Optional() private readonly configService?: ConfigService,
  ) {
    // Truncate hostname to 255 characters to match DB column constraint
    this.instanceId = os.hostname().substring(0, 255);
  }

  beforeApplicationShutdown(signal?: string): void {
    this.beginShutdown(signal);
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    this.beginShutdown(signal);

    if (this.inFlightJobs.size === 0) {
      this.logger.log(
        `[Scheduled Job] Graceful shutdown complete (signal=${signal ?? 'none'}, no in-flight jobs)`,
      );
      return;
    }

    const graceMs = this.getShutdownGraceTimeoutMs();
    this.logger.log(
      `[Scheduled Job] Waiting up to ${graceMs}ms for ${this.inFlightJobs.size} in-flight cron job(s) to finish (signal=${signal ?? 'none'})`,
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), graceMs);
      timer.unref?.();
    });

    const outcome = await Promise.race([
      Promise.allSettled(Array.from(this.inFlightJobs)).then(
        () => 'drained' as const,
      ),
      timeoutPromise,
    ]);

    if (timer) {
      clearTimeout(timer);
    }

    if (outcome === 'timeout') {
      this.logger.warn(
        `[Scheduled Job] Shutdown grace timeout (${graceMs}ms) reached with ${this.inFlightJobs.size} in-flight job(s) still running`,
      );
    } else {
      this.logger.log(
        '[Scheduled Job] All in-flight cron jobs finished cleanly before shutdown',
      );
    }
  }

  private beginShutdown(signal?: string): void {
    if (this.isShuttingDown) {
      return;
    }
    this.isShuttingDown = true;
    this.logger.log(
      `[Scheduled Job] Stopping cron scheduler on shutdown (signal=${signal ?? 'none'})`,
    );

    if (!this.schedulerRegistry) {
      return;
    }

    try {
      const cronJobs = this.schedulerRegistry.getCronJobs();
      for (const [name, job] of cronJobs.entries()) {
        try {
          void job.stop();
        } catch (error) {
          this.logger.warn(
            `[Scheduled Job] Failed to stop cron job ${name}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(
        `[Scheduled Job] Failed to enumerate cron jobs during shutdown: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private getShutdownGraceTimeoutMs(): number {
    const raw = this.configService?.get<string | number>(
      'CRON_SHUTDOWN_GRACE_MS',
    );
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
    return ScheduledJobsService.DEFAULT_SHUTDOWN_GRACE_TIMEOUT_MS;
  }

  private async trackJob(
    jobName: string,
    work: () => Promise<void>,
  ): Promise<void> {
    if (this.isShuttingDown) {
      this.logger.warn(
        `[Scheduled Job] Skipping ${jobName} because application shutdown is in progress`,
      );
      return;
    }

    const run = work().finally(() => {
      this.inFlightJobs.delete(run);
    });
    this.inFlightJobs.add(run);
    return run;
  }

  /**
   * Liveness heartbeat — confirms the scheduler is running every minute.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  heartbeat(): void {
    if (this.isShuttingDown) {
      return;
    }
    this.logger.log('[Cron] Heartbeat OK');
  }

  /**
   * Hard-deletes accounts whose GDPR erasure completed more than 30 days ago.
   * performHardDelete existed but nothing ever called it, so the deletion the
   * API promises never actually happened.
   */
  @Cron('0 3 * * *')
  async hardDeleteErasuredAccounts(): Promise<void> {
    return this.trackJob('hardDeleteErasuredAccounts', async () => {
      try {
        const result = await this.accountDeletionService.performHardDelete();
        if (result.processed > 0) {
          this.logger.log(
            `[Scheduled Job] Hard-deleted ${result.deleted} of ${result.processed} completed erasure requests`,
          );
        }
      } catch (error) {
        this.logger.error(
          `[Scheduled Job] Hard delete failed: ${(error as Error).message}`,
        );
      }
    });
  }

  /**
   * Auto-resume suspended currency pairs every minute
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async autoResumePairs(): Promise<void> {
    return this.trackJob('autoResumePairs', async () => {
      try {
        const resumedCount = await this.currencyPairService.autoResumePairs();
        if (resumedCount > 0) {
          this.logger.log(
            `[Scheduled Job] Auto-resumed ${resumedCount} currency pairs`,
          );
        }
      } catch (error) {
        this.logger.error('[Scheduled Job] Auto-resume pairs failed:', error);
      }
    });
  }

  /**
   * Sync wallet balance snapshots every 10 minutes
   * Updates the cached balance snapshot from live Stellar data
   */
  @Cron('0 */10 * * * *')
  async syncWalletBalances(): Promise<void> {
    return this.trackJob('syncWalletBalances', async () => {
      this.logger.log('[Scheduled Job] Starting wallet balance snapshot sync');

      try {
        const result = await this.usersService.syncWalletBalanceSnapshots();
        this.logger.log(
          `[Scheduled Job] Wallet balance sync completed: ${result.updated} synced, ${result.failed} failed out of ${result.processed} processed`,
        );
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        this.logger.error(
          `[Scheduled Job] Wallet balance sync failed: ${errorMessage}`,
        );
      }
    });
  }

  /**
   * Reconcile pending transactions every 2 minutes
   * Checks Stellar network for transaction status and updates database accordingly
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async reconcilePendingTransactions(): Promise<void> {
    return this.trackJob('reconcilePendingTransactions', async () => {
      this.logger.log(
        '[Scheduled Job] Starting pending transaction reconciliation',
      );

      try {
        // Atomically claim pending transactions for this instance
        const pendingTransactions = await this.claimPendingTransactions();

        if (pendingTransactions.length === 0) {
          this.logger.log(
            '[Scheduled Job] No pending transactions to reconcile',
          );
          return;
        }

        this.logger.log(
          `[Scheduled Job] Claimed ${pendingTransactions.length} pending transactions`,
        );

        // Process each transaction sequentially
        for (let i = 0; i < pendingTransactions.length; i++) {
          const transaction = pendingTransactions[i];
          if (this.isShuttingDown) {
            this.logger.log(
              `[Scheduled Job] Shutdown requested; releasing locks for ${pendingTransactions.length - i} remaining pending transaction(s)`,
            );
            await Promise.allSettled(
              pendingTransactions
                .slice(i)
                .map((remaining) => this.clearTransactionLock(remaining.id)),
            );
            break;
          }

          try {
            await this.reconcileTransaction(transaction);
          } catch (error) {
            this.logger.error(
              `[Scheduled Job] Error reconciling transaction ${transaction.id}:`,
              error,
            );
          } finally {
            // Clear the lock after processing (success or failure)
            await this.clearTransactionLock(transaction.id);
          }
        }

        this.logger.log(
          '[Scheduled Job] Pending transaction reconciliation completed',
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error in pending transaction reconciliation:',
          error,
        );
      }
    });
  }

  /**
   * Retry failed transactions every 5 minutes
   * Attempts to re-verify failed transactions in case of temporary Stellar network issues
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async retryFailedTransactions(): Promise<void> {
    return this.trackJob('retryFailedTransactions', async () => {
      this.logger.log('[Scheduled Job] Starting failed transaction retry');

      try {
        // Fetch transactions that failed in the last 24 hours
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

        const failedTransactions = await this.transactionRepository.find({
          where: {
            status: TransactionStatus.FAILED,
          },
          relations: ['user'],
        });

        const recentFailedTxs = failedTransactions.filter(
          (tx) => tx.updatedAt >= twentyFourHoursAgo && tx.txHash,
        );

        if (recentFailedTxs.length === 0) {
          this.logger.log('[Scheduled Job] No failed transactions to retry');
          return;
        }

        this.logger.log(
          `[Scheduled Job] Found ${recentFailedTxs.length} failed transactions to retry`,
        );

        for (const transaction of recentFailedTxs) {
          if (this.isShuttingDown) {
            this.logger.log(
              '[Scheduled Job] Shutdown requested; stopping failed transaction retry before next claim',
            );
            break;
          }

          // Try to claim the transaction for retry
          const claimed = await this.claimTransactionForRetry(transaction.id);
          if (!claimed) {
            continue;
          }

          try {
            await this.retryTransaction(transaction);
          } catch (error) {
            this.logger.error(
              `[Scheduled Job] Error retrying transaction ${transaction.id}:`,
              error,
            );
          } finally {
            // Clear the lock after processing (success or failure)
            await this.clearTransactionLock(transaction.id);
          }
        }

        this.logger.log('[Scheduled Job] Failed transaction retry completed');
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error in failed transaction retry:',
          error,
        );
      }
    });
  }

  /**
   * Check user-configured exchange rate alerts every 5 minutes.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async checkRateAlerts(): Promise<void> {
    return this.trackJob('checkRateAlerts', async () => {
      this.logger.log('[Scheduled Job] Starting rate alert evaluation');

      try {
        const result = await this.rateAlertsService.checkAndTriggerAlerts();
        this.logger.log(
          `[Scheduled Job] Rate alerts checked=${result.checked}, triggered=${result.triggered}, reactivated=${result.reactivated}`,
        );

        // Dispatch webhooks for triggered alerts if needed
        // result.triggeredAlerts.forEach(alert => {
        //   this.webhookService.dispatch('rate_alert.triggered', alert, alert.userId);
        // });
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error while checking rate alerts:',
          error,
        );
      }
    });
  }

  /**
   * Verify the double-entry ledger every 6 hours and notify admins on mismatch.
   */
  @Cron('0 0 */6 * * *')
  async verifyLedgerIntegrity(): Promise<void> {
    return this.trackJob('verifyLedgerIntegrity', async () => {
      this.logger.log('[Scheduled Job] Starting ledger verification');

      try {
        const result = await this.ledgerVerificationService.verify();

        if (result.status === 'BALANCED') {
          this.logger.log(
            '[Scheduled Job] Ledger verification completed: balanced',
          );
          return;
        }

        this.logger.warn(
          `[Scheduled Job] Ledger discrepancy detected: ${result.discrepancies
            .map((item) => `${item.currency}=${item.amountDelta}`)
            .join(', ')}`,
        );
      } catch (error) {
        this.logger.error('[Scheduled Job] Ledger verification failed:', error);
      }
    });
  }

  /**
   * Clean up old notifications every day at 2 AM.
   * - READ notifications older than 30 days are deleted.
   * - UNREAD notifications older than 90 days are deleted.
   */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async cleanupOldNotifications(): Promise<void> {
    return this.trackJob('cleanupOldNotifications', async () => {
      this.logger.log('[Scheduled Job] Starting old notification cleanup');

      try {
        const now = new Date();

        const thirtyDaysAgo = new Date(now);
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        const ninetyDaysAgo = new Date(now);
        ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

        // Delete READ notifications older than 30 days
        const readResult = await this.notificationRepository
          .createQueryBuilder()
          .delete()
          .from(Notification)
          .where('isRead = :isRead AND "createdAt" < :cutoff', {
            isRead: true,
            cutoff: thirtyDaysAgo,
          })
          .execute();

        const readDeleted = readResult.affected ?? 0;
        this.logger.log(
          `[Cleanup] Deleted ${readDeleted} READ notifications older than 30 days`,
        );

        // Delete UNREAD notifications older than 90 days
        const unreadResult = await this.notificationRepository
          .createQueryBuilder()
          .delete()
          .from(Notification)
          .where('isRead = :isRead AND "createdAt" < :cutoff', {
            isRead: false,
            cutoff: ninetyDaysAgo,
          })
          .execute();

        const unreadDeleted = unreadResult.affected ?? 0;
        this.logger.log(
          `[Cleanup] Deleted ${unreadDeleted} UNREAD notifications older than 90 days`,
        );

        this.logger.log(
          `[Scheduled Job] Notification cleanup completed — ${readDeleted + unreadDeleted} total records removed`,
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error in notification cleanup:',
          error,
        );
      }
    });
  }

  /**
   * Sync wallet balances from Stellar into User.balances snapshot every 5 minutes
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async syncWalletBalancesSnapshot(): Promise<void> {
    return this.trackJob('syncWalletBalancesSnapshot', async () => {
      this.logger.log('[Scheduled Job] Starting wallet balances snapshot sync');

      try {
        const result = await this.usersService.syncWalletBalanceSnapshots();
        this.logger.log(
          `[Scheduled Job] Wallet snapshot sync completed (${result.updated}/${result.processed} users updated)`,
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error in wallet balances snapshot sync:',
          error,
        );
      }
    });
  }

  /**
   * Record daily balance snapshots for all users at 23:55 UTC
   */
  @Cron('55 23 * * *')
  async recordDailyBalanceSnapshots(): Promise<void> {
    return this.trackJob('recordDailyBalanceSnapshots', async () => {
      this.logger.log(
        '[Scheduled Job] Starting daily balance snapshot recording',
      );

      try {
        const count = await (
          this.analyticsService as any
        ).recordBalanceSnapshotsForAllUsers();
        this.logger.log(
          `[Scheduled Job] Balance snapshots recorded for ${count} users`,
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error recording balance snapshots:',
          error,
        );
      }
    });
  }

  /**
   * Process scheduled audit log exports every day at 1 AM
   */
  @Cron('0 1 * * *')
  async processScheduledAuditExports(): Promise<void> {
    return this.trackJob('processScheduledAuditExports', async () => {
      this.logger.log(
        '[Scheduled Job] Starting scheduled audit log exports processing',
      );

      try {
        const result = await this.auditLogsService.processScheduledExports();
        this.logger.log(
          `[Scheduled Job] Scheduled audit exports processed: ${result.processed} succeeded, ${result.failed} failed`,
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error in scheduled audit exports:',
          error,
        );
      }
    });
  }

  /**
   * Process failed webhook deliveries every minute
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async processWebhookRetries(): Promise<void> {
    return this.trackJob('processWebhookRetries', async () => {
      try {
        await this.webhookService.processRetries();
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Webhook retry process failed:',
          error,
        );
      }
    });
  }

  /**
   * Helper method to reconcile a single transaction
   */
  private async reconcileTransaction(transaction: Transaction): Promise<void> {
    this.logger.log(
      `[Reconciliation] Processing transaction ${transaction.id} (hash: ${transaction.txHash})`,
    );

    if (!transaction.txHash) {
      this.logger.warn(
        `[Reconciliation] Transaction ${transaction.id} has no txHash, cannot verify`,
      );
      return;
    }

    try {
      // Verify transaction on Stellar
      const verificationResult = await this.stellarService.verifyTransaction(
        transaction.txHash,
      );

      this.logger.log(
        `[Reconciliation] Transaction ${transaction.id} verification result: ${verificationResult.status}`,
      );

      if (verificationResult.status === 'SUCCESS') {
        await this.handleSuccessfulTransaction(transaction);
      } else if (verificationResult.status === 'FAILED') {
        await this.handleFailedTransaction(transaction);
      } else {
        // Still pending, do nothing
        this.logger.debug(
          `[Reconciliation] Transaction ${transaction.id} still pending on chain`,
        );
      }
    } catch (error) {
      this.logger.error(
        `[Reconciliation] Error verifying transaction ${transaction.id}:`,
        error,
      );
      // Don't update status, retry next time
    }
  }

  /**
   * Helper method to handle a successfully verified transaction
   */
  private async handleSuccessfulTransaction(
    transaction: Transaction,
  ): Promise<void> {
    this.logger.log(
      `[Reconciliation] Handling successful transaction ${transaction.id}`,
    );

    // Update transaction status
    transaction.status = TransactionStatus.SUCCESS;
    await this.transactionRepository.save(transaction);
    await this.redisService.del('admin_stats');

    this.taxQueue
      .add('process-transaction', { transactionId: transaction.id })
      .catch((e) =>
        this.logger.error(
          `Failed to enqueue tax processing for reconciled transaction ${transaction.id}: ${e.message}`,
        ),
      );

    // Update user balance for deposits
    if (transaction.type === TransactionType.DEPOSIT) {
      try {
        await this.updateUserBalance(
          transaction.userId,
          transaction.currency,
          transaction.amount,
        );

        this.logger.log(
          `[Reconciliation] User balance updated for deposit ${transaction.id}`,
        );
      } catch (error) {
        this.logger.error(
          `[Reconciliation] Error updating balance for deposit ${transaction.id}:`,
          error,
        );
      }
    }

    // Create notification for user
    try {
      const notificationMessage =
        transaction.type === TransactionType.DEPOSIT
          ? `Your deposit of ${transaction.amount} ${transaction.currency} has been confirmed`
          : `Your withdrawal of ${transaction.amount} ${transaction.currency} has been confirmed`;

      await this.notificationsService.dispatch(
        transaction.userId,
        NotificationType.TRANSACTION,
        `${transaction.type} Confirmed`,
        notificationMessage,
        {
          transactionId: transaction.id,
          type: transaction.type,
          amount: transaction.amount.toString(),
          currency: transaction.currency,
          txHash: transaction.txHash,
        },
      );

      this.logger.log(
        `[Reconciliation] Notification created for transaction ${transaction.id}`,
      );
    } catch (error) {
      this.logger.error(
        `[Reconciliation] Error creating notification for transaction ${transaction.id}:`,
        error,
      );
    }

    // Dispatch Webhook
    this.webhookService
      .dispatch('transaction.completed', transaction, transaction.userId)
      .catch((e) => this.logger.error(`Webhook dispatch failed: ${e.message}`));

    // Enqueue AML ${comp} check
    this.amlService
      .enqueue(transaction.id)
      .catch((e) => this.logger.error(`AML enqueue failed: ${e.message}`));
  }

  /**
   * Helper method to handle a failed transaction
   */
  private async handleFailedTransaction(
    transaction: Transaction,
  ): Promise<void> {
    this.logger.log(
      `[Reconciliation] Handling failed transaction ${transaction.id}`,
    );

    // Update transaction status
    transaction.status = TransactionStatus.FAILED;
    transaction.failureReason =
      'Transaction failed on blockchain during reconciliation';
    await this.transactionRepository.save(transaction);

    // Refund balance if withdrawal
    if (transaction.type === TransactionType.WITHDRAW) {
      try {
        await this.updateUserBalance(
          transaction.userId,
          transaction.currency,
          transaction.amount,
        );

        this.logger.log(
          `[Reconciliation] User balance refunded for failed withdrawal ${transaction.id}`,
        );
      } catch (error) {
        this.logger.error(
          `[Reconciliation] Error refunding balance for withdrawal ${transaction.id}:`,
          error,
        );
      }
    }

    // Create notification for user about failure
    try {
      const notificationMessage =
        transaction.type === TransactionType.DEPOSIT
          ? `Your deposit of ${transaction.amount} ${transaction.currency} failed`
          : `Your withdrawal of ${transaction.amount} ${transaction.currency} failed`;

      await this.notificationsService.dispatch(
        transaction.userId,
        NotificationType.TRANSACTION,
        `${transaction.type} Failed`,
        notificationMessage,
        {
          transactionId: transaction.id,
          type: transaction.type,
          amount: transaction.amount.toString(),
          currency: transaction.currency,
          failureReason: transaction.failureReason || 'unknown',
        },
      );

      this.logger.log(
        `[Reconciliation] Failure notification created for transaction ${transaction.id}`,
      );
    } catch (error) {
      this.logger.error(
        `[Reconciliation] Error creating failure notification for transaction ${transaction.id}:`,
        error,
      );
    }

    // Dispatch Webhook
    this.webhookService
      .dispatch('transaction.failed', transaction, transaction.userId)
      .catch((e) => this.logger.error(`Webhook dispatch failed: ${e.message}`));
  }

  /**
   * Helper method to retry a failed transaction
   */
  private async retryTransaction(transaction: Transaction): Promise<void> {
    this.logger.log(
      `[Retry] Attempting to re-verify failed transaction ${transaction.id}`,
    );

    if (!transaction.txHash) {
      this.logger.warn(
        `[Retry] Cannot retry transaction ${transaction.id} because it has no hash`,
      );
      return;
    }

    try {
      const verificationResult = await this.stellarService.verifyTransaction(
        transaction.txHash,
      );

      if (verificationResult.status === 'SUCCESS') {
        this.logger.log(
          `[Retry] Transaction ${transaction.id} was actually successful, updating status`,
        );

        transaction.status = TransactionStatus.SUCCESS;
        await this.transactionRepository.save(transaction);

        // Handle the successful transaction
        await this.handleSuccessfulTransaction(transaction);
      }
    } catch (error) {
      this.logger.error(
        `[Retry] Error retrying transaction ${transaction.id}:`,
        error,
      );
    }
  }

  /**
   * Atomically claim pending transactions for processing by this instance.
   * Uses DB-level UPDATE with WHERE clause to prevent race conditions.
   * Only claims transactions that are:
   * - Status is PENDING
   * - Not currently locked (processingLockedAt IS NULL)
   * - Or lock has expired (processingLockedAt < expiry timestamp)
   */
  private async claimPendingTransactions(): Promise<Transaction[]> {
    const expiryTimestamp = new Date(Date.now() - this.LOCK_EXPIRY_MS);

    // Atomic UPDATE to claim transactions
    const updateResult = await this.transactionRepository
      .createQueryBuilder()
      .update(Transaction)
      .set({
        processingLockedAt: new Date(),
        processingLockedBy: this.instanceId,
      })
      .where(
        'status = :status AND ("processingLockedAt" IS NULL OR "processingLockedAt" < :expiry)',
        {
          status: TransactionStatus.PENDING,
          expiry: expiryTimestamp,
        },
      )
      .execute();

    const claimedCount = updateResult.affected ?? 0;

    if (claimedCount === 0) {
      return [];
    }

    // Fetch only transactions claimed by this instance
    return this.transactionRepository.find({
      where: {
        status: TransactionStatus.PENDING,
        processingLockedBy: this.instanceId,
      },
      relations: ['user'],
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * Clear the processing lock for a transaction after processing.
   */
  private async clearTransactionLock(transactionId: string): Promise<void> {
    await this.transactionRepository.update(transactionId, {
      processingLockedAt: null,
      processingLockedBy: null,
    });
  }

  /**
   * Atomically claim a single transaction for retry by this instance.
   * Returns true if the transaction was successfully claimed.
   */
  private async claimTransactionForRetry(
    transactionId: string,
  ): Promise<boolean> {
    const expiryTimestamp = new Date(Date.now() - this.LOCK_EXPIRY_MS);

    const updateResult = await this.transactionRepository
      .createQueryBuilder()
      .update(Transaction)
      .set({
        processingLockedAt: new Date(),
        processingLockedBy: this.instanceId,
      })
      .where(
        'id = :id AND status = :status AND ("processingLockedAt" IS NULL OR "processingLockedAt" < :expiry)',
        {
          id: transactionId,
          status: TransactionStatus.FAILED,
          expiry: expiryTimestamp,
        },
      )
      .execute();

    return (updateResult.affected ?? 0) > 0;
  }

  /**
   * Adjust a user balance atomically. Positive credits, negative debits
   * (guarded against overdraw). Delegates to BalanceService so the check and
   * the write are one statement, never a read-modify-write.
   */
  private async updateUserBalance(
    userId: string,
    currency: string,
    amount: Decimal.Value,
  ): Promise<void> {
    this.logger.debug(
      `[Balance Update] Updating balance for user ${userId}: ${amount.toString()} ${currency}`,
    );

    const newBalance = await this.balanceService.applyDelta(
      userId,
      currency,
      amount,
    );

    this.logger.debug(
      `[Balance Update] Balance updated for user ${userId}: now ${newBalance} ${currency}`,
    );
  }

  /**
   * Finalize expired DAO governance proposals every 5 minutes
   * Checks ACTIVE proposals past votingEndAt, calculates results, and submits on-chain if passing
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async finalizeExpiredProposals(): Promise<void> {
    return this.trackJob('finalizeExpiredProposals', async () => {
      try {
        await this.proposalService.finalizeExpiredProposals();
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Failed to finalize expired proposals:',
          error instanceof Error ? error.message : String(error),
        );
      }
    });
  }

  /**
   * Clean up expired idempotency records every day at 3 AM.
   * Deletes records where expiresAt < NOW().
   */
  @Cron('0 3 * * *')
  async cleanupExpiredIdempotencyRecords(): Promise<void> {
    return this.trackJob('cleanupExpiredIdempotencyRecords', async () => {
      this.logger.log(
        '[Scheduled Job] Starting expired idempotency records cleanup',
      );

      try {
        const result = await this.idempotencyRepository
          .createQueryBuilder()
          .delete()
          .from(IdempotencyRecord)
          .where('expiresAt < NOW()')
          .execute();

        const deletedCount = result.affected ?? 0;
        this.logger.log(
          `[Scheduled Job] Idempotency records cleanup completed — ${deletedCount} expired records removed`,
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error in idempotency records cleanup:',
          error,
        );
      }
    });
  }

  /**
   * Sync OFAC SDN list every Sunday at 02:00 UTC
   */
  @Cron('0 2 * * 0')
  async syncOfacList(): Promise<void> {
    return this.trackJob('syncOfacList', async () => {
      this.logger.log('[Scheduled Job] Starting weekly OFAC SDN list sync');
      try {
        const count = await this.sanctionsService.syncOfacList();
        this.logger.log(`[Scheduled Job] OFAC sync complete: ${count} entries`);
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] OFAC sync failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    });
  }

  /**
   * Re-screen all approved KYC users on the 1st of every month at 03:00 UTC
   */
  @Cron('0 3 1 * *')
  async rescreenAllUsers(): Promise<void> {
    return this.trackJob('rescreenAllUsers', async () => {
      this.logger.log('[Scheduled Job] Starting monthly KYC re-screening');
      try {
        const result = await this.sanctionsService.rescreenAllUsers();
        this.logger.log(
          `[Scheduled Job] Re-screening complete: ${result.processed} processed, ${result.failed} failed`,
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Re-screening failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
    });
  }

  /**
   * Daily loan repayment processing — auto-debits scheduled repayments and
   * applies overdue penalties. Runs at midnight every day.
   */
  @Cron('0 0 0 * * *')
  async processLoanRepayments(): Promise<void> {
    return this.trackJob('processLoanRepayments', async () => {
      this.logger.log(
        '[Scheduled Job] Starting daily loan repayment processing',
      );
      try {
        await this.loansService.processScheduledRepayments();
        this.logger.log('[Scheduled Job] Scheduled repayments processed');
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Failed to process scheduled repayments:',
          error,
        );
      }

      try {
        await this.loansService.applyOverduePenalties();
        this.logger.log('[Scheduled Job] Overdue penalties applied');
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Failed to apply overdue penalties:',
          error,
        );
      }
    });
  }

  /**
   * Perform hard delete of user data 30 days after account deletion request
   * (GDPR Article 17 - right to erasure hard delete)
   */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async hardDeleteExpiredAccounts(): Promise<void> {
    return this.trackJob('hardDeleteExpiredAccounts', async () => {
      this.logger.log(
        '[Scheduled Job] Starting hard delete of expired anonymized accounts',
      );

      try {
        const result = await this.dataSource.manager.query(`
          DELETE FROM "refresh_token" WHERE "userId" IN (
            SELECT u.id FROM users u
            JOIN data_requests dr ON dr."userId" = u.id
            WHERE u."isDeleted" = true
            AND dr.type = 'DELETION'
            AND dr.status = 'COMPLETE'
            AND dr."completedAt" < NOW() - INTERVAL '30 days'
          );
        `);

        const deletedUsers = await this.dataSource.manager
          .createQueryBuilder()
          .delete()
          .from('users')
          .where('"isDeleted" = true')
          .andWhere(
            'id IN (SELECT "userId" FROM data_requests WHERE type = \'DELETION\' AND status = \'COMPLETE\' AND "completedAt" < :cutoff)',
            {
              cutoff: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
            },
          )
          .execute();

        this.logger.log(
          `[Scheduled Job] Hard delete completed — ${deletedUsers.affected} users permanently removed`,
        );
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Fatal error in hard delete of expired accounts:',
          error,
        );
      }
    });
  }

  @Cron('5 0 * * *')
  async accrueVaultInterest(): Promise<void> {
    return this.trackJob('accrueVaultInterest', async () => {
      this.logger.log('[Scheduled Job] Starting vault interest accrual');
      try {
        await this.vaultsService.accrueInterest();
        this.logger.log('[Scheduled Job] Vault interest accrual completed');
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Vault interest accrual failed:',
          error,
        );
      }
    });
  }

  @Cron('0 * * * *')
  async processVaultMaturity(): Promise<void> {
    return this.trackJob('processVaultMaturity', async () => {
      this.logger.log('[Scheduled Job] Starting vault maturity check');
      try {
        await this.vaultsService.processMaturity();
        this.logger.log('[Scheduled Job] Vault maturity check completed');
      } catch (error) {
        this.logger.error(
          '[Scheduled Job] Vault maturity check failed:',
          error,
        );
      }
    });
  }

  @Cron('0 6 * * *')
  async processVaultAutoDeposits(): Promise<void> {
    return this.trackJob('processVaultAutoDeposits', async () => {
      this.logger.log('[Scheduled Job] Starting vault auto-deposits');
      try {
        await this.vaultsService.processAutoDeposits();
        this.logger.log('[Scheduled Job] Vault auto-deposits completed');
      } catch (error) {
        this.logger.error('[Scheduled Job] Vault auto-deposits failed:', error);
      }
    });
  }
}
