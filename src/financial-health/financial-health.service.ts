import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, MoreThanOrEqual } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import {
  FinancialHealthScore,
  HealthGrade,
} from './entities/financial-health-score.entity';
import Decimal from 'decimal.js';
import {
  Transaction,
  TransactionStatus,
} from '../transactions/entities/transaction.entity';
import { User } from '../users/user.entity';
import { VaultTransaction } from '../vaults/entities/vault-transaction.entity';
import { LoanRepayment, RepaymentStatus } from '../loans/entities/loan-repayment.entity';

/**
 * Injection token for the notifier used to announce score changes.
 * Optional: when nothing is bound, score changes are simply not announced.
 */
export const FINANCIAL_HEALTH_NOTIFIER = 'FINANCIAL_HEALTH_NOTIFIER';

export interface FinancialHealthNotifier {
  send(
    userId: string,
    type: string,
    payload: Record<string, any>,
  ): Promise<unknown>;
}

@Injectable()
export class FinancialHealthService {
  private readonly logger = new Logger(FinancialHealthService.name);

  constructor(
    @InjectRepository(FinancialHealthScore)
    private readonly scoreRepo: Repository<FinancialHealthScore>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Transaction)
    private readonly transactionRepo: Repository<Transaction>,
    @InjectRepository(VaultTransaction)
    private readonly vaultTxRepo: Repository<VaultTransaction>,
    @InjectRepository(LoanRepayment)
    private readonly repaymentRepo: Repository<LoanRepayment>,
    private readonly dataSource: DataSource,
    @Optional()
    @Inject(FINANCIAL_HEALTH_NOTIFIER)
    private readonly notificationService?: FinancialHealthNotifier,
  ) {}

  async getLatestScore(userId: string): Promise<FinancialHealthScore | null> {
    if (!userId) {
      throw new BadRequestException('userId is required');
    }

    return this.scoreRepo.findOne({
      where: { userId },
      order: { calculatedAt: 'DESC' },
    });
  }

  async getHistory(
    userId: string,
    weeks = 12,
  ): Promise<FinancialHealthScore[]> {
    if (!userId) {
      throw new BadRequestException('userId is required');
    }
    if (weeks < 1 || weeks > 52) {
      throw new BadRequestException('weeks must be between 1 and 52');
    }

    return this.scoreRepo
      .createQueryBuilder('score')
      .where('score.userId = :userId', { userId })
      .orderBy('score.calculatedAt', 'DESC')
      .take(weeks)
      .getMany();
  }

  async qualifyLoanRateAdjustment(
    userId: string,
    baseRate: number,
  ): Promise<number> {
    const latest = await this.getLatestScore(userId);
    if (latest && latest.score >= 80) {
      return new Decimal(baseRate).minus('0.005').toNumber(); // Reduce by 0.5%
    }
    return baseRate;
  }

  /**
   * Weekly analytical score generation pass
   * Fires every Monday at 01:00 UTC
   */
  @Cron('0 1 * * 1')
  async runWeeklyEvaluationCron(): Promise<void> {
    this.logger.log(
      'Starting weekly Financial Health Evaluation pipeline loop...',
    );

    let activeUsers: { userId: string }[];
    try {
      activeUsers = await this.dataSource
        .getRepository(Transaction)
        .createQueryBuilder('transaction')
        .select('DISTINCT transaction.userId', 'userId')
        .where('transaction.status = :status', {
          status: TransactionStatus.SUCCESS,
        })
        .getRawMany();
    } catch (err) {
      this.logger.error('Weekly financial health evaluation query failed', err);
      return;
    }

    for (const row of activeUsers) {
      try {
        await this.calculateAndSaveScore(row.userId);
      } catch (err) {
        this.logger.error(
          `Failed to evaluate score metrics for user ${row.userId}:`,
          err,
        );
      }
    }
  }

  async calculateAndSaveScore(userId: string): Promise<FinancialHealthScore> {
    const telemetry = await this.gatherUserTelemetry(userId);
    const previous = await this.getLatestScore(userId);
    const prevScoreVal = previous ? previous.score : 0;

    const savingsRateScore = Math.min(
      20,
      new Decimal(telemetry.savingsRate).mul(20).toNumber(),
    );
    const spendingConsistencyScore = telemetry.lowSpendingVariance ? 15 : 5;

    const loanRepaymentScore = Math.max(
      0,
      20 - telemetry.missedPayments * 5,
    );

    const diversificationScore = telemetry.currencyCount >= 3 ? 15 : 5;
    const transactionFrequencyScore =
      telemetry.txCountMonthly >= 5 && telemetry.txCountMonthly <= 30
        ? 10
        : 4;

    const kycTierScore =
      telemetry.kycTier === 'ENHANCED'
        ? 10
        : telemetry.kycTier === 'STANDARD'
          ? 6
          : 3;
    const accountAgeScore =
      telemetry.accountAgeMonths >= 6
        ? 10
        : telemetry.accountAgeMonths >= 3
          ? 6
          : 3;

    const totalScore = Math.round(
      savingsRateScore +
        spendingConsistencyScore +
        loanRepaymentScore +
        diversificationScore +
        transactionFrequencyScore +
        kycTierScore +
        accountAgeScore,
    );

    let grade = HealthGrade.POOR;
    if (totalScore >= 80) grade = HealthGrade.EXCELLENT;
    else if (totalScore >= 60) grade = HealthGrade.GOOD;
    else if (totalScore >= 40) grade = HealthGrade.FAIR;

    const potentialTips = [
      {
        key: 'savings',
        score: savingsRateScore,
        max: 20,
        text: 'Increase your monthly deposits into vaults or staking to boost your savings rate.',
      },
      {
        key: 'loans',
        score: loanRepaymentScore,
        max: 20,
        text: 'Ensure all loan obligations are settled on schedule to rebuild your repayment index.',
      },
      {
        key: 'diversify',
        score: diversificationScore,
        max: 15,
        text: 'Hold balances across 3 or more asset types to increase portfolio resilience.',
      },
      {
        key: 'spending',
        score: spendingConsistencyScore,
        max: 15,
        text: 'Stabilize your weekly outflow margins to establish reliable credit habits.',
      },
    ];

    const tips = potentialTips
      .sort((a, b) => a.score / a.max - b.score / b.max)
      .slice(0, 3)
      .map((t) => t.text);

    const delta = totalScore - prevScoreVal;

    const healthScore = this.scoreRepo.create({
      userId,
      score: totalScore,
      grade,
      breakdown: {
        savingsRateScore,
        spendingConsistencyScore,
        loanRepaymentScore,
        diversificationScore,
        transactionFrequencyScore,
        kycTierScore,
        accountAgeScore,
      },
      tips,
      previousScore: prevScoreVal,
      scoreDelta: delta,
    });

    const saved = await this.scoreRepo.save(healthScore);

    if (!this.notificationService) {
      return saved;
    }

    if (delta > 10) {
      await this.notificationService.send(
        userId,
        'CONGRATULATIONS_FINANCIAL_HEALTH_IMPROVED',
        { score: totalScore },
      );
    } else if (delta < -10) {
      await this.notificationService.send(
        userId,
        'FINANCIAL_HEALTH_DROP_ADVICE',
        { tips },
      );
    }

    return saved;
  }

  private async gatherUserTelemetry(userId: string) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new BadRequestException('User not found');
    }

    const now = Date.now();
    const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
    const ninetyDaysAgo = new Date(now - 90 * 24 * 60 * 60 * 1000);

    const txCountMonthly = await this.transactionRepo.count({
      where: {
        userId,
        status: TransactionStatus.SUCCESS,
        createdAt: MoreThanOrEqual(thirtyDaysAgo),
      },
    });

    const successfulTx = await this.transactionRepo.find({
      where: { userId, status: TransactionStatus.SUCCESS, createdAt: MoreThanOrEqual(ninetyDaysAgo) },
      select: ['amount', 'currency', 'type'],
    });

    const nonZeroCurrencies = new Set<string>();
    for (const [currency, amount] of Object.entries(user.balances || {})) {
      if (Number(amount) > 0) nonZeroCurrencies.add(currency.toUpperCase());
    }
    for (const tx of successfulTx) {
      if (tx.currency) nonZeroCurrencies.add(String(tx.currency).toUpperCase());
    }

    const deposits = await this.vaultTxRepo
      .createQueryBuilder('vt')
      .innerJoin('vt.vault', 'vault')
      .select('COALESCE(SUM(vt.amount), 0)', 'total')
      .where('vault.userId = :userId', { userId })
      .andWhere('vt.type = :type', { type: 'DEPOSIT' })
      .andWhere('vt.createdAt >= :since', { since: ninetyDaysAgo })
      .getRawOne<{ total: string }>();
    const depositTotal = new Decimal(deposits?.total ?? '0');

    const inflowTypes = new Set(['DEPOSIT', 'LOAN_DISBURSEMENT']);
    const inflowTotal = successfulTx
      .filter((t) => inflowTypes.has(String((t as any).type)))
      .reduce((sum, t) => sum.plus(new Decimal(t.amount || '0')), new Decimal(0));

    const savingsRate = inflowTotal.gt(0)
      ? Decimal.min(1, depositTotal.div(inflowTotal)).toNumber()
      : (depositTotal.gt(0) ? 1 : 0);

    const missedPayments = await this.repaymentRepo
      .createQueryBuilder('r')
      .innerJoin('r.loan', 'loan')
      .where('loan.userId = :userId', { userId })
      .andWhere('r.status = :status', { status: RepaymentStatus.OVERDUE })
      .getCount();

    const accountAgeMonths = Math.max(
      0,
      Math.floor((now - new Date(user.createdAt).getTime()) / (30 * 24 * 60 * 60 * 1000)),
    );

    // Simple spending consistency proxy: fewer large swings in monthly counts => stable.
    const lowSpendingVariance = txCountMonthly <= 60;

    return {
      savingsRate,
      lowSpendingVariance,
      missedPayments,
      currencyCount: nonZeroCurrencies.size,
      txCountMonthly,
      kycTier: user.kycTier || 'STANDARD',
      accountAgeMonths,
    };
  }
}
