import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import Decimal from 'decimal.js';
import { RateAlert, RateAlertCondition } from './entities/rate-alert.entity';
import { CreateRateAlertDto } from './dto/create-rate-alert.dto';
import { ListRateAlertsDto } from './dto/list-rate-alert.dto';
import { RateAlertResponseDto } from './dto/rate-alert-response.dto';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { AuditAction } from '../audit-logs/enums/audit-action.enum';
import { CurrenciesService } from '../currencies/currencies.service';
import { WebhookService } from '../webhooks/services/webhook.service';
import { UnifiedActivityFeedService } from '../unified-activity-feed/unified-activity-feed.service';
import { ActivityFeedType } from '../unified-activity-feed/entities/activity-feed-item.entity';
import type { PaginatedRateAlertsDto } from './rate-alerts.controller';

/** Configurable per-user active alert cap. Default: 20. */
const MAX_ACTIVE_ALERTS_PER_USER = Number(
  process.env.MAX_ACTIVE_ALERTS_PER_USER ?? 20,
);

export interface RateAlertCheckResult {
  checked: number;
  triggered: number;
  reactivated: number;
}

@Injectable()
export class RateAlertsService {
  private readonly logger = new Logger(RateAlertsService.name);

  constructor(
    @InjectRepository(RateAlert)
    private readonly rateAlertsRepository: Repository<RateAlert>,
    private readonly exchangeRatesService: ExchangeRatesService,
    private readonly notificationsService: NotificationsService,
    private readonly auditLogsService: AuditLogsService,
    private readonly currenciesService: CurrenciesService,
    private readonly webhookService: WebhookService,
    private readonly activityFeedService: UnifiedActivityFeedService,
  ) {}

  async createAlert(
    userId: string,
    dto: CreateRateAlertDto,
  ): Promise<RateAlertResponseDto> {
    const fromCurrency = dto.fromCurrency.toUpperCase().trim();
    const toCurrency = dto.toCurrency.toUpperCase().trim();

    if (fromCurrency === toCurrency) {
      throw new BadRequestException(
        'fromCurrency and toCurrency must be different',
      );
    }

    await Promise.all([
      this.currenciesService.validateCurrency(fromCurrency),
      this.currenciesService.validateCurrency(toCurrency),
    ]);

    // Enforce per-user active alert cap.
    const activeCount = await this.rateAlertsRepository.count({
      where: { userId, isActive: true },
    });
    if (activeCount >= MAX_ACTIVE_ALERTS_PER_USER) {
      throw new BadRequestException(
        `You may have at most ${MAX_ACTIVE_ALERTS_PER_USER} active rate alerts`,
      );
    }

    // Reject exact duplicates (same user/from/to/condition/targetRate that are still active).
    const existing = await this.rateAlertsRepository.findOne({
      where: {
        userId,
        fromCurrency,
        toCurrency,
        condition: dto.condition,
        targetRate: dto.targetRate.toString(),
        isActive: true,
      },
    });
    if (existing) {
      throw new ConflictException(
        'An identical active rate alert already exists',
      );
    }

    const alert = this.rateAlertsRepository.create({
      userId,
      fromCurrency,
      toCurrency,
      targetRate: dto.targetRate.toString(),
      condition: dto.condition,
      recurring: dto.recurring ?? false,
      isActive: true,
      triggeredAt: null,
      notifiedAt: null,
    });

    const saved = await this.rateAlertsRepository.save(alert);

    return this.toResponseDto(saved);
  }

  async getUserAlerts(
    userId: string,
    query?: ListRateAlertsDto,
  ): Promise<PaginatedRateAlertsDto> {
    const page = query?.page ?? 1;
    const limit = Math.min(query?.limit ?? 25, 100);
    const skip = (page - 1) * limit;

    const [alerts, total] = await this.rateAlertsRepository.findAndCount({
      where: { userId },
      order: { createdAt: 'DESC' },
      skip,
      take: limit,
    });

    return {
      data: alerts.map((alert) => this.toResponseDto(alert)),
      total,
      page,
      limit,
    };
  }

  async deleteAlert(userId: string, alertId: string): Promise<void> {
    const alert = await this.rateAlertsRepository.findOne({
      where: { id: alertId, userId },
    });

    if (!alert) {
      throw new NotFoundException('Rate alert not found');
    }

    await this.rateAlertsRepository.delete(alert.id);
  }

  /**
   * Re-activate a previously triggered alert owned by the user.
   * Clears the triggeredAt timestamp and sets isActive back to true.
   * @throws NotFoundException when the alert does not exist or is not owned by the user
   */
  async resetAlert(
    userId: string,
    alertId: string,
  ): Promise<RateAlertResponseDto> {
    const alert = await this.rateAlertsRepository.findOne({
      where: { id: alertId, userId },
    });

    if (!alert) {
      throw new NotFoundException('Rate alert not found');
    }

    alert.isActive = true;
    alert.triggeredAt = null;
    if ('notifiedAt' in alert) {
      (alert as any).notifiedAt = null;
    }

    const saved = await this.rateAlertsRepository.save(alert);

    return this.toResponseDto(saved);
  }

  async checkAndTriggerAlerts(): Promise<RateAlertCheckResult> {
    const reactivated = await this.reactivateRecurringAlerts();

    const activeAlerts = await this.rateAlertsRepository.find({
      where: { isActive: true },
    });

    if (activeAlerts.length === 0) {
      return {
        checked: 0,
        triggered: 0,
        reactivated,
      };
    }

    const rateByPair = new Map<string, Decimal>();
    const uniquePairs: Set<string> = new Set(
      activeAlerts.map((alert) => `${alert.fromCurrency}|${alert.toCurrency}`),
    );

    for (const pair of uniquePairs) {
      const [fromCurrency, toCurrency] = pair.split('|');

      try {
        const rateResult = await this.exchangeRatesService.getRate(
          fromCurrency,
          toCurrency,
        );
        // @ts-ignore - Pre-existing type issue
        rateByPair.set(pair, new Decimal(String(rateResult.rate)));
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Failed to fetch rate for ${fromCurrency}/${toCurrency}: ${errorMessage}`,
        );
      }
    }

    let triggered = 0;

    for (const alert of activeAlerts) {
      const pair = `${alert.fromCurrency}|${alert.toCurrency}`;
      const currentRate = rateByPair.get(pair);

      if (currentRate === undefined) {
        continue;
      }

      const shouldTrigger = this.shouldTriggerAlert(
        alert.condition,
        currentRate,
        new Decimal(alert.targetRate),
      );

      if (!shouldTrigger) {
        continue;
      }

      await this.triggerAlert(alert, currentRate);
      triggered += 1;
    }

    return {
      checked: activeAlerts.length,
      triggered,
      reactivated,
    };
  }

  private shouldTriggerAlert(
    condition: RateAlertCondition,
    currentRate: Decimal,
    targetRate: Decimal,
  ): boolean {
    if (condition === RateAlertCondition.ABOVE) {
      return currentRate.greaterThanOrEqualTo(targetRate);
    }
    return currentRate.lessThanOrEqualTo(targetRate);
  }

  private async triggerAlert(
    alert: RateAlert,
    currentRate: Decimal,
  ): Promise<void> {
    const currentRateNum = currentRate.toNumber();
    const now = new Date();

    // Atomically claim the alert before dispatching side effects.
    const claim = await this.rateAlertsRepository
      .createQueryBuilder()
      .update(RateAlert)
      .set({ isActive: false, triggeredAt: now })
      .where('id = :id AND "isActive" = true', { id: alert.id })
      .execute();

    if (!claim.affected || claim.affected === 0) {
      return;
    }

    await this.notificationsService.dispatch(
      alert.userId,
      NotificationType.RATE_ALERT_TRIGGERED,
      'Rate Alert Triggered',
      `${alert.fromCurrency}/${alert.toCurrency} is now ${currentRateNum}. Your ${alert.condition} ${alert.targetRate} alert was triggered.`,
      {
        alertId: alert.id,
        fromCurrency: alert.fromCurrency,
        toCurrency: alert.toCurrency,
        condition: alert.condition,
        targetRate: alert.targetRate,
        currentRate: currentRateNum,
        recurring: alert.recurring,
      },
    );

    await this.activityFeedService
      .append(
        alert.userId,
        ActivityFeedType.RATE_ALERT_TRIGGER,
        alert.id,
        'RateAlert',
      )
      .catch((err) =>
        this.logger.error(
          `Failed to append rate alert trigger activity: ${err.message}`,
        ),
      );

    await this.auditLogsService.logSystemEvent(
      AuditAction.RATE_ALERT_TRIGGERED,
      alert.id,
      {
        userId: alert.userId,
        fromCurrency: alert.fromCurrency,
        toCurrency: alert.toCurrency,
        condition: alert.condition,
        targetRate: alert.targetRate,
        currentRate: currentRateNum,
        recurring: alert.recurring,
        triggeredAt: now.toISOString(),
      },
    );

    this.webhookService
      .dispatch('rate_alert.triggered', alert, alert.userId)
      .catch((err) =>
        this.logger.error(`Webhook dispatch failed: ${err.message}`),
      );
  }

  private async reactivateRecurringAlerts(): Promise<number> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const recurringAlerts = await this.rateAlertsRepository.find({
      where: {
        recurring: true,
        isActive: false,
        triggeredAt: LessThanOrEqual(cutoff),
      },
    });

    if (recurringAlerts.length === 0) {
      return 0;
    }

    recurringAlerts.forEach((alert) => {
      alert.isActive = true;
    });

    await this.rateAlertsRepository.save(recurringAlerts);

    return recurringAlerts.length;
  }

  private toResponseDto(alert: RateAlert): RateAlertResponseDto {
    return {
      id: alert.id,
      userId: alert.userId,
      fromCurrency: alert.fromCurrency,
      toCurrency: alert.toCurrency,
      targetRate: alert.targetRate,
      condition: alert.condition,
      isActive: alert.isActive,
      recurring: alert.recurring,
      triggeredAt: alert.triggeredAt,
      notifiedAt: alert.notifiedAt ?? null,
      createdAt: alert.createdAt,
    };
  }
}
