import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  MicroSavingsRule,
  MicroSavingsTriggerType,
} from './entities/micro-savings-rule.entity';
import { MicroSavingsContribution } from './entities/micro-savings-contribution.entity';
import { VaultsService } from '../../vaults/vaults.service';
import { UsersService } from '../../users/users.service';
import {
  CreateMicroSavingsRuleDto,
  UpdateMicroSavingsRuleDto,
} from './dto/micro-savings.dto';
import { SavingsVault } from '../../vaults/entities/savings-vault.entity';
import { VaultStatus } from '../../vaults/enum/vault-status.enum';

@Injectable()
export class MicroSavingsService {
  private readonly logger = new Logger(MicroSavingsService.name);

  constructor(
    @InjectRepository(MicroSavingsRule)
    private readonly ruleRepo: Repository<MicroSavingsRule>,
    @InjectRepository(MicroSavingsContribution)
    private readonly contributionRepo: Repository<MicroSavingsContribution>,
    @InjectRepository(SavingsVault)
    private readonly vaultRepo: Repository<SavingsVault>,
    private readonly vaultsService: VaultsService,
    private readonly usersService: UsersService,
    private readonly dataSource: DataSource,
  ) {}

  private startOfUtcDay(date = new Date()): Date {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
  }

  private async getOwnedActiveVault(userId: string, vaultId: string): Promise<SavingsVault> {
    const vault = await this.vaultRepo.findOne({ where: { id: vaultId } });
    if (!vault || vault.userId !== userId) {
      throw new NotFoundException('Target vault not found');
    }
    if (vault.status !== VaultStatus.ACTIVE) {
      throw new BadRequestException('Target vault is not active');
    }
    return vault;
  }

  async createRule(
    userId: string,
    dto: CreateMicroSavingsRuleDto,
  ): Promise<MicroSavingsRule> {
    await this.getOwnedActiveVault(userId, dto.targetVaultId);
    const rule = this.ruleRepo.create({
      userId,
      targetVaultId: dto.targetVaultId,
      triggerType: dto.triggerType,
      saveAmount: dto.saveAmount.toString(),
      perTransactionConfig: dto.perTransactionConfig ?? null,
      balanceThresholdConfig: dto.balanceThresholdConfig ?? null,
      maxDailyContribution: dto.maxDailyContribution.toString(),
    });
    return this.ruleRepo.save(rule);
  }

  async listActiveRules(
    userId: string,
  ): Promise<(MicroSavingsRule & { todayContribution: number })[]> {
    const rules = await this.ruleRepo.find({
      where: { userId, isActive: true },
      order: { createdAt: 'DESC' },
    });
    const today = this.startOfUtcDay();

    return Promise.all(
      rules.map(async (rule) => {
        const todayTotal = await this.contributionRepo
          .createQueryBuilder('c')
          .select('COALESCE(SUM(c.amount), 0)', 'total')
          .where('c.ruleId = :ruleId', { ruleId: rule.id })
          .andWhere('c.createdAt >= :today', { today })
          .getRawOne<{ total: string }>();
        return {
          ...rule,
          todayContribution: parseFloat(todayTotal?.total ?? '0'),
        };
      }),
    );
  }

  async updateRule(
    userId: string,
    ruleId: string,
    dto: UpdateMicroSavingsRuleDto,
  ): Promise<MicroSavingsRule> {
    const rule = await this.ruleRepo.findOne({ where: { id: ruleId, userId } });
    if (!rule) throw new NotFoundException('Micro-savings rule not found');
    if (dto.targetVaultId) {
      await this.getOwnedActiveVault(userId, dto.targetVaultId);
      rule.targetVaultId = dto.targetVaultId;
    }
    if (dto.saveAmount !== undefined)
      rule.saveAmount = dto.saveAmount.toString();
    if (dto.perTransactionConfig !== undefined)
      rule.perTransactionConfig = dto.perTransactionConfig;
    if (dto.balanceThresholdConfig !== undefined)
      rule.balanceThresholdConfig = dto.balanceThresholdConfig;
    if (dto.maxDailyContribution !== undefined)
      rule.maxDailyContribution = dto.maxDailyContribution.toString();
    if (dto.isActive !== undefined) rule.isActive = dto.isActive;
    return this.ruleRepo.save(rule);
  }

  async deleteRule(userId: string, ruleId: string): Promise<void> {
    const rule = await this.ruleRepo.findOne({ where: { id: ruleId, userId } });
    if (!rule) throw new NotFoundException('Micro-savings rule not found');
    await this.ruleRepo.remove(rule);
  }

  async getHistory(
    userId: string,
    page = 1,
    limit = 50,
  ): Promise<{ contributions: MicroSavingsContribution[]; total: number }> {
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimitRaw = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    const safeLimit = Math.min(safeLimitRaw, 100);
    const [contributions, total] = await this.contributionRepo.findAndCount({
      where: { userId },
      order: { createdAt: 'DESC' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
    });
    return { contributions, total };
  }

  async getTodayContributionTotal(ruleId: string): Promise<number> {
    const today = this.startOfUtcDay();
    const result = await this.contributionRepo
      .createQueryBuilder('c')
      .select('COALESCE(SUM(c.amount), 0)', 'total')
      .where('c.ruleId = :ruleId', { ruleId })
      .andWhere('c.createdAt >= :today', { today })
      .getRawOne<{ total: string }>();
    return parseFloat(result?.total ?? '0');
  }

  async evaluatePerTransaction(
    userId: string,
    transactionId: string,
    transactionAmount: number,
    currency: string,
  ): Promise<void> {
    const rules = await this.ruleRepo.find({
      where: {
        userId,
        isActive: true,
        triggerType: MicroSavingsTriggerType.PER_TRANSACTION,
      },
    });

    for (const rule of rules) {
      try {
        const vault = await this.vaultRepo.findOne({ where: { id: rule.targetVaultId } });
        if (!vault || vault.userId !== userId || vault.status !== VaultStatus.ACTIVE) continue;
        if (vault.currency.toUpperCase() !== (currency || '').toUpperCase()) continue;

        const cfg = rule.perTransactionConfig ?? {};
        if (
          cfg.minTransactionAmount &&
          transactionAmount < cfg.minTransactionAmount
        )
          continue;

        let saveAmount = parseFloat(rule.saveAmount);
        if (cfg.savePercent && cfg.savePercent > 0) {
          const pct = Math.min(cfg.savePercent, 100);
          saveAmount = transactionAmount * (pct / 100);
        }

        await this.applyContribution(rule, saveAmount, 'PER_TRANSACTION', transactionId, null);
      } catch (err) {
        this.logger.error(
          `Per-transaction micro-savings failed for rule ${rule.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async evaluateBalanceThreshold(
    userId: string,
    currency: string,
  ): Promise<void> {
    const rules = await this.ruleRepo.find({
      where: {
        userId,
        isActive: true,
        triggerType: MicroSavingsTriggerType.BALANCE_THRESHOLD,
      },
    });

    const user = await this.usersService.findById(userId);
    if (!user) return;

    const balance = parseFloat(user.balances?.[currency]?.toString() ?? '0');

    for (const rule of rules) {
      try {
        const vault = await this.vaultRepo.findOne({ where: { id: rule.targetVaultId } });
        if (!vault || vault.userId !== userId || vault.status !== VaultStatus.ACTIVE) continue;
        if (vault.currency.toUpperCase() !== (currency || '').toUpperCase()) continue;

        const cfg = rule.balanceThresholdConfig ?? {};
        const threshold = cfg.thresholdAmount ?? 0;
        if (balance <= threshold) continue;

        let saveAmount: number;
        if (cfg.saveExcess) {
          saveAmount = balance - threshold;
        } else {
          saveAmount = parseFloat(rule.saveAmount);
        }

        await this.applyContribution(rule, saveAmount, 'BALANCE_THRESHOLD', null, null);
      } catch (err) {
        this.logger.error(
          `Balance-threshold micro-savings failed for rule ${rule.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async evaluateSpendingGoalHit(
    userId: string,
    spendingGoalId: string,
  ): Promise<void> {
    // SPENDING_GOAL_HIT is intentionally not accepted as a creatable trigger.
    // This method is kept as a no-op to avoid dead-trigger side effects.
    this.logger.debug(
      `Ignoring SPENDING_GOAL_HIT evaluation for user ${userId}, goal ${spendingGoalId}`,
    );
  }

  private async applyContribution(
    rule: MicroSavingsRule,
    requestedAmount: number,
    triggerType: string,
    sourceTransactionId: string | null,
    sourceSpendingGoalId: string | null,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const lockedRule = await manager.findOne(MicroSavingsRule, {
        where: { id: rule.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedRule || !lockedRule.isActive || lockedRule.userId !== rule.userId) {
        return;
      }

      const today = this.startOfUtcDay();
      const todayTotalRaw = await manager
        .createQueryBuilder(MicroSavingsContribution, 'c')
        .select('COALESCE(SUM(c.amount), 0)', 'total')
        .where('c.ruleId = :ruleId', { ruleId: lockedRule.id })
        .andWhere('c.createdAt >= :today', { today })
        .getRawOne<{ total: string }>();
      const todayTotal = parseFloat(todayTotalRaw?.total ?? '0');
      const dailyCap = parseFloat(lockedRule.maxDailyContribution);
      const remaining = dailyCap - todayTotal;
      const amount = Math.min(requestedAmount, remaining);
      if (amount <= 0) return;

      if (sourceTransactionId) {
        const existing = await manager.findOne(MicroSavingsContribution, {
          where: { ruleId: lockedRule.id, sourceTransactionId },
        });
        if (existing) return;
      }

      await this.vaultsService.deposit(lockedRule.userId, lockedRule.targetVaultId, amount);

      const contribution = manager.create(MicroSavingsContribution, {
        ruleId: lockedRule.id,
        userId: lockedRule.userId,
        vaultId: lockedRule.targetVaultId,
        amount: amount.toString(),
        triggerType,
        sourceTransactionId: sourceTransactionId ?? null,
        sourceSpendingGoalId: sourceSpendingGoalId ?? null,
      });
      await manager.save(MicroSavingsContribution, contribution);
    });
  }
}
