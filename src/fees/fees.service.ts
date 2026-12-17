import {
  Injectable,
  NotFoundException,
  Logger,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { Decimal } from 'decimal.js';
import {
  FeeConfig,
  FeeTransactionType,
  FeeType,
} from './entities/fee-config.entity';
import { FeeRecord } from './entities/fee-record.entity';
import { CreateFeeConfigDto } from './dtos/create-fee-config.dto';
import { UpdateFeeConfigDto } from './dtos/update-fee-config.dto';

export interface CalculatedFee {
  feeAmount: number;
  feeCurrency: string;
  feeType: FeeType;
  feeValue?: string;
}

@Injectable()
export class FeesService {
  private readonly logger = new Logger(FeesService.name);

  constructor(
    @InjectRepository(FeeConfig)
    private readonly feeConfigRepository: Repository<FeeConfig>,
    @InjectRepository(FeeRecord)
    private readonly feeRecordRepository: Repository<FeeRecord>,
  ) {}

  /**
   * Calculate the fee for a given transaction type, currency, and amount.
   * Uses the active fee configuration that matches the transaction type and currency.
   * Falls back to a wildcard currency config ('*') if no exact match is found.
   */
  async calculateFee(
    transactionType: FeeTransactionType,
    currency: string,
    amount: number,
  ): Promise<CalculatedFee> {
    const config = await this.findActiveConfig(transactionType, currency);

    if (!config) {
      return {
        feeAmount: 0,
        feeCurrency: currency,
        feeType: FeeType.FLAT,
        feeValue: '0',
      };
    }

    let feeAmountDecimal: Decimal;

    if (config.feeType === FeeType.FLAT) {
      feeAmountDecimal = new Decimal(config.feeValue);
    } else {
      const percentage = new Decimal(config.feeValue);
      feeAmountDecimal = percentage.div(100).mul(amount);

      const minFee = config.minFee ? new Decimal(config.minFee) : null;
      const maxFee = config.maxFee ? new Decimal(config.maxFee) : null;

      if (minFee !== null && feeAmountDecimal.lt(minFee)) {
        feeAmountDecimal = minFee;
      }
      if (maxFee !== null && feeAmountDecimal.gt(maxFee)) {
        feeAmountDecimal = maxFee;
      }
    }

    // Round to 8 decimal places to match the precision used in the DB
    const feeAmount = feeAmountDecimal.toDecimalPlaces(8).toNumber();

    return {
      feeAmount,
      feeCurrency: currency,
      feeType: config.feeType,
      feeValue: config.feeValue,
    };
  }

  /**
   * Persist a fee record for a completed transaction.
   */
  async recordFee(
    transactionId: string,
    userId: string,
    fee: CalculatedFee,
    manager?: EntityManager,
  ): Promise<FeeRecord> {
    const record = this.feeRecordRepository.create({
      transactionId,
      userId,
      feeAmount: fee.feeAmount.toFixed(8),
      feeCurrency: fee.feeCurrency,
      feeType: fee.feeType,
    });

    if (manager) {
      return manager.save(FeeRecord, record);
    }

    return this.feeRecordRepository.save(record);
  }

  /**
   * Retrieve the fee record associated with a specific transaction.
   */
  async getFeeRecordByTransactionId(
    transactionId: string,
  ): Promise<FeeRecord | null> {
    return this.feeRecordRepository.findOne({ where: { transactionId } });
  }

  // ── Admin CRUD ─────────────────────────────────────────────────────────────

  /**
   * List all fee configurations, ordered by transaction type and currency.
   */
  async getFeeConfigs(): Promise<FeeConfig[]> {
    return this.feeConfigRepository.find({
      order: { transactionType: 'ASC', currency: 'ASC' },
    });
  }

  /**
   * Create a new fee configuration rule.
   */
  async createFeeConfig(dto: CreateFeeConfigDto): Promise<FeeConfig> {
    if (
      dto.feeType === FeeType.FLAT &&
      (dto.minFee != null || dto.maxFee != null)
    ) {
      throw new BadRequestException(
        'minFee and maxFee are only applicable for percentage-based fees',
      );
    }

    if (
      dto.minFee != null &&
      dto.maxFee != null &&
      new Decimal(dto.minFee).gt(dto.maxFee)
    ) {
      throw new BadRequestException('minFee cannot be greater than maxFee');
    }

    const existing = await this.feeConfigRepository.findOne({
      where: {
        transactionType: dto.transactionType,
        currency: dto.currency.toUpperCase(),
        isActive: true,
      },
    });

    if (existing) {
      throw new ConflictException(
        `An active fee config already exists for ${dto.transactionType} / ${dto.currency}. ` +
          'Deactivate or update the existing rule first.',
      );
    }

    const partial: Partial<FeeConfig> = {
      transactionType: dto.transactionType,
      currency: dto.currency.toUpperCase(),
      feeType: dto.feeType,
      feeValue: dto.feeValue.toString(),
      minFee: dto.minFee?.toString() ?? null,
      maxFee: dto.maxFee?.toString() ?? null,
    };

    const config = this.feeConfigRepository.create(partial);
    let saved: FeeConfig;
    try {
      saved = await this.feeConfigRepository.save(config);
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException(
          `An active fee config already exists for ${dto.transactionType} / ${dto.currency}.`,
        );
      }
      throw error;
    }

    this.logger.log(
      `Fee config created: ${config.transactionType} / ${config.currency} — ` +
        `${config.feeType} ${config.feeValue}`,
    );

    return saved;
  }

  /**
   * Update an existing fee configuration rule.
   */
  async updateFeeConfig(
    id: string,
    dto: UpdateFeeConfigDto,
  ): Promise<FeeConfig> {
    const config = await this.feeConfigRepository.findOne({ where: { id } });

    if (!config) {
      throw new NotFoundException(`Fee config with ID '${id}' not found`);
    }

    const resolvedFeeType = dto.feeType ?? config.feeType;
    const resolvedTransactionType =
      dto.transactionType ?? config.transactionType;
    const resolvedCurrency =
      dto.currency !== undefined ? dto.currency.toUpperCase() : config.currency;
    const resolvedIsActive = dto.isActive ?? config.isActive;
    const clearMinFee = dto.minFee === null;
    const clearMaxFee = dto.maxFee === null;
    const resolvedMinFee =
      dto.minFee !== undefined && dto.minFee !== null ? dto.minFee : clearMinFee ? null : config.minFee;
    const resolvedMaxFee =
      dto.maxFee !== undefined && dto.maxFee !== null ? dto.maxFee : clearMaxFee ? null : config.maxFee;

    if (resolvedFeeType === FeeType.FLAT) {
      if (resolvedMinFee != null || resolvedMaxFee != null) {
        throw new BadRequestException(
          'minFee and maxFee are only applicable for percentage-based fees',
        );
      }
    }

    if (
      resolvedMinFee != null &&
      resolvedMaxFee != null &&
      new Decimal(resolvedMinFee).gt(resolvedMaxFee)
    ) {
      throw new BadRequestException('minFee cannot be greater than maxFee');
    }

    if (resolvedIsActive) {
      const existing = await this.feeConfigRepository.findOne({
        where: {
          transactionType: resolvedTransactionType,
          currency: resolvedCurrency,
          isActive: true,
        },
      });
      if (existing && existing.id !== config.id) {
        throw new ConflictException(
          `An active fee config already exists for ${resolvedTransactionType} / ${resolvedCurrency}. ` +
            'Deactivate or update the existing rule first.',
        );
      }
    }

    config.transactionType = resolvedTransactionType;
    config.currency = resolvedCurrency;
    if (dto.feeType !== undefined) {
      config.feeType = dto.feeType;
      if (dto.feeType === FeeType.FLAT) {
        if (dto.minFee === undefined) (config as any).minFee = null;
        if (dto.maxFee === undefined) (config as any).maxFee = null;
      }
    }
    if (dto.feeValue !== undefined) {
      config.feeValue = dto.feeValue.toString();
    }
    if (dto.minFee !== undefined) {
      config.minFee = dto.minFee === null ? null : (dto.minFee as number).toString();
    }
    if (dto.maxFee !== undefined) {
      config.maxFee = dto.maxFee === null ? null : (dto.maxFee as number).toString();
    }
    if (dto.isActive !== undefined) {
      config.isActive = dto.isActive;
    }

    let saved: FeeConfig;
    try {
      saved = await this.feeConfigRepository.save(config);
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException(
          `An active fee config already exists for ${resolvedTransactionType} / ${resolvedCurrency}.`,
        );
      }
      throw error;
    }

    this.logger.log(`Fee config updated: ${saved.id}`);

    return saved;
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /**
   * Find the active fee config for a given transaction type and currency.
   * Falls back to a wildcard ('*') currency config if no exact match exists.
   */
  private async findActiveConfig(
    transactionType: FeeTransactionType,
    currency: string,
  ): Promise<FeeConfig | null> {
    const exactMatch = await this.feeConfigRepository.findOne({
      where: {
        transactionType,
        currency: currency.toUpperCase(),
        isActive: true,
      },
    });

    if (exactMatch) {
      return exactMatch;
    }

    // Fallback: wildcard currency config
    return this.feeConfigRepository.findOne({
      where: {
        transactionType,
        currency: '*',
        isActive: true,
      },
    });
  }

  private isUniqueViolation(
    error: unknown,
  ): error is { code?: string; driverError?: { code?: string } } {
    if (typeof error !== 'object' || error === null) {
      return false;
    }
    const queryError = error as {
      code?: string;
      driverError?: { code?: string };
    };
    return (
      queryError.code === '23505' || queryError.driverError?.code === '23505'
    );
  }
}
