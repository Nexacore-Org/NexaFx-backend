import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Referral, ReferralStatus } from './entities/referral.entity';
import { User } from '../users/user.entity';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../transactions/entities/transaction.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { ReferralStatsDto } from './dto/referral-stats.dto';
import { ReferralItemDto } from './dto/referral-item.dto';
import { FirebaseService } from '../firebase/firebase.service';
import { WebhookService } from '../webhooks/services/webhook.service';
import { UnifiedActivityFeedService } from '../unified-activity-feed/unified-activity-feed.service';
import { ActivityFeedType } from '../unified-activity-feed/entities/activity-feed-item.entity';

@Injectable()
export class ReferralsService {
  private readonly logger = new Logger(ReferralsService.name);

  constructor(
    @InjectRepository(Referral)
    private readonly referralsRepository: Repository<Referral>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(Transaction)
    private readonly transactionsRepository: Repository<Transaction>,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    private readonly firebaseService: FirebaseService,
    private readonly webhookService: WebhookService,
    private readonly activityFeedService: UnifiedActivityFeedService,
    private readonly dataSource: DataSource,
  ) {}

  async createPendingReferral(
    referrerId: string,
    refereeId: string,
  ): Promise<Referral> {
    if (referrerId === refereeId) {
      throw new BadRequestException('Users cannot refer themselves');
    }

    const existing = await this.referralsRepository.findOne({
      where: { refereeId },
    });

    if (existing) {
      return existing;
    }

    const referral = this.referralsRepository.create({
      referrerId,
      refereeId,
      status: ReferralStatus.PENDING,
      rewardAmount: null,
      rewardCurrency: null,
      rewardedAt: null,
    });

    return this.referralsRepository.save(referral);
  }

  async getReferralStats(userId: string): Promise<ReferralStatsDto> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const referrals = await this.referralsRepository.find({
      where: { referrerId: userId },
    });

    const pendingRewards = referrals.filter(
      (referral) => referral.status === ReferralStatus.PENDING,
    ).length;

    const totalEarnedByCurrency = referrals
      .filter((referral) => referral.status === ReferralStatus.REWARDED)
      .reduce((acc, referral) => {
        const currency = referral.rewardCurrency || 'USD';
        const amount = parseFloat(referral.rewardAmount ?? '0');
        acc[currency] = (acc[currency] ?? 0) + amount;
        return acc;
      }, {} as Record<string, number>);

    return {
      referralCode: user.referralCode,
      referralCount: referrals.length,
      pendingRewards,
      totalEarned: totalEarnedByCurrency,
    } as unknown as ReferralStatsDto;
  }

  private maskEmail(email?: string | null): string {
    if (!email) return '***';
    const [local, domain] = email.split('@');
    if (!domain) return '***';
    const maskedLocal = local ? `${local[0]}***` : '***';
    const domainParts = domain.split('.');
    const domainName = domainParts[0] || '';
    const tld = domainParts.slice(1).join('.') || '';
    const maskedDomain = `${domainName[0] || '*'}***${tld ? `.${tld}` : ''}`;
    return `${maskedLocal}@${maskedDomain}`;
  }

  async getUserReferrals(
    userId: string,
    page = 1,
    limit = 20,
  ): Promise<ReferralItemDto[]> {
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimitRaw = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
    const safeLimit = Math.min(safeLimitRaw, 100);
    if (safeLimitRaw > 100) {
      throw new BadRequestException('limit must not exceed 100');
    }

    const referrals = await this.referralsRepository.find({
      where: { referrerId: userId },
      relations: ['referee'],
      order: { createdAt: 'DESC' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
    });

    return referrals.map((referral) => ({
      id: referral.id,
      maskedEmail: this.maskEmail(referral.referee?.email),
      firstName: referral.referee?.firstName ?? '',
      status: referral.status,
      createdAt: referral.createdAt,
    }));
  }

  async findByUserId(userId: string): Promise<Referral[]> {
    return this.referralsRepository.find({
      where: [{ referrerId: userId }, { refereeId: userId }],
      order: { createdAt: 'DESC' },
    });
  }

  async processReferralReward(refereeId: string): Promise<void> {
    const referee = await this.usersRepository.findOne({
      where: { id: refereeId },
    });

    if (!referee || !referee.referredBy) {
      return;
    }

    let referral = await this.referralsRepository.findOne({
      where: { refereeId },
    });

    if (!referral) {
      referral = await this.createPendingReferral(
        referee.referredBy,
        refereeId,
      );
    }

    if (referral.status === ReferralStatus.REWARDED) {
      return;
    }

    const onChainDepositCount = await this.transactionsRepository
      .createQueryBuilder('transaction')
      .where('transaction.userId = :userId', { userId: refereeId })
      .andWhere('transaction.type = :type', { type: TransactionType.DEPOSIT })
      .andWhere('transaction.status = :status', {
        status: TransactionStatus.SUCCESS,
      })
      .andWhere('transaction.txHash IS NOT NULL')
      .andWhere("transaction.txHash <> ''")
      .getCount();

    if (onChainDepositCount === 0) {
      return;
    }

    const rewardAmount =
      this.configService.get<string>('REFERRAL_REWARD_AMOUNT') || '0';
    const rewardCurrency =
      this.configService.get<string>('REFERRAL_REWARD_CURRENCY') || 'USD';

    const rewarded = await this.dataSource.transaction(async (manager) => {
      const lockedReferral = await manager.findOne(Referral, {
        where: { id: referral.id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!lockedReferral || lockedReferral.status === ReferralStatus.REWARDED) {
        return null;
      }

      const confirmedDepositCount = await manager
        .createQueryBuilder(Transaction, 'transaction')
        .where('transaction.userId = :userId', { userId: refereeId })
        .andWhere('transaction.type = :type', { type: TransactionType.DEPOSIT })
        .andWhere('transaction.status = :status', {
          status: TransactionStatus.SUCCESS,
        })
        .andWhere('transaction.txHash IS NOT NULL')
        .andWhere("transaction.txHash <> ''")
        .getCount();

      if (confirmedDepositCount === 0) {
        return null;
      }

      const referrer = await manager.findOne(User, {
        where: { id: lockedReferral.referrerId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!referrer) {
        throw new NotFoundException('Referrer not found');
      }

      const balances = { ...(referrer.balances || {}) };
      const current = parseFloat(String(balances[rewardCurrency] ?? 0));
      balances[rewardCurrency] = current + parseFloat(rewardAmount);
      referrer.balances = balances as any;
      await manager.save(User, referrer);

      lockedReferral.status = ReferralStatus.REWARDED;
      lockedReferral.rewardAmount = rewardAmount;
      lockedReferral.rewardCurrency = rewardCurrency;
      lockedReferral.rewardedAt = new Date();
      const savedReferral = await manager.save(Referral, lockedReferral);

      const rewardTx = manager.create(Transaction, {
        userId: lockedReferral.referrerId,
        type: TransactionType.DEPOSIT,
        amount: String(rewardAmount),
        currency: rewardCurrency,
        status: TransactionStatus.SUCCESS,
        reference: `referral:${savedReferral.id}`,
        metadata: {
          source: 'REFERRAL_REWARD',
          referralId: savedReferral.id,
          refereeId,
        },
      } as Partial<Transaction>);
      await manager.save(Transaction, rewardTx);

      return { saved: savedReferral, referrer };
    });

    if (!rewarded) {
      return;
    }

    const { saved, referrer } = rewarded;

    await this.activityFeedService
      .append(
        saved.referrerId,
        ActivityFeedType.REFERRAL_REWARD,
        saved.id,
        'Referral',
      )
      .catch((err) =>
        this.logger.error(`Failed to append referral activity: ${err.message}`),
      );

    await this.notificationsService.dispatch(
      saved.referrerId,
      NotificationType.TRANSACTION,
      'Referral Reward Earned',
      `You earned ${rewardAmount} ${rewardCurrency} from your referral.`,
      {
        referralId: saved.id,
        refereeId,
        rewardAmount: rewardAmount.toString(),
        rewardCurrency,
      },
    );

    if (referrer && referrer.fcmTokens && referrer.fcmTokens.length > 0) {
      this.firebaseService
        .sendToTokens(
          referrer.fcmTokens,
          'Referral Reward Earned',
          `You earned ${rewardAmount} ${rewardCurrency} from your referral.`,
          {
            referralId: saved.id,
          },
        )
        .catch((err) =>
          this.logger.error(`Failed to send Referral FCM: ${err.message}`),
        );
    }

    this.logger.log(
      `Referral reward issued for referrer ${saved.referrerId} and referee ${refereeId}`,
    );

    this.webhookService
      .dispatch('referral.rewarded', saved, saved.referrerId)
      .catch((err) =>
        this.logger.error(`Webhook dispatch failed: ${err.message}`),
      );
  }
}
