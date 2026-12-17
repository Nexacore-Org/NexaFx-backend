import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  PortfolioSnapshot,
  HoldingSnapshot,
} from './entities/portfolio-snapshot.entity';
import { WalletsService } from '../wallets/wallets.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';

export interface PortfolioValuation {
  totalValueUsd: number;
  holdings: HoldingSnapshot[];
  snapshotId: string;
  createdAt: Date;
}

@Injectable()
export class PortfolioService {
  private readonly logger = new Logger(PortfolioService.name);

  constructor(
    @InjectRepository(PortfolioSnapshot)
    private readonly snapshotRepo: Repository<PortfolioSnapshot>,
    private readonly walletsService: WalletsService,
    private readonly exchangeRatesService: ExchangeRatesService,
  ) {}

  /**
   * Compute the current portfolio value for a user by aggregating all wallet
   * balances and converting each asset to USD via the live exchange-rate cache.
   * Persists a snapshot row so historical trends can be queried later.
   */
  async computeAndSnapshot(userId: string): Promise<PortfolioValuation> {
    const pageSize = 50;
    const firstPage = await this.walletsService.listWallets(
      userId,
      1,
      pageSize,
    );
    const wallets = [...firstPage.items];
    const totalPages = Math.ceil(firstPage.total / pageSize);
    for (let page = 2; page <= totalPages; page++) {
      const result = await this.walletsService.listWallets(
        userId,
        page,
        pageSize,
      );
      wallets.push(...result.items);
    }

    // Accumulate per-currency totals across all wallets
    const currencyTotals: Record<string, number> = {};
    for (const wallet of wallets) {
      for (const balance of wallet.balances) {
        const currency = balance.asset.toUpperCase();
        const amount = parseFloat(balance.balance) || 0;
        currencyTotals[currency] = (currencyTotals[currency] ?? 0) + amount;
      }
    }

    // Convert each holding to USD using the exchange-rate service
    let totalValueUsd = 0;
    const holdingsRaw: Array<{
      currency: string;
      amount: number;
      usdValue: number | null;
      priced: boolean;
    }> = [];

    for (const [currency, amount] of Object.entries(currencyTotals)) {
      try {
        const rateResult = await this.exchangeRatesService.getRate(
          currency,
          'USD',
        );
        const usdValue = amount * rateResult.rate;
        totalValueUsd += usdValue;
        holdingsRaw.push({ currency, amount, usdValue, priced: true });
      } catch {
        this.logger.warn(
          `Exchange rate unavailable for ${currency}->USD; holding value is unpriced`,
        );
        holdingsRaw.push({ currency, amount, usdValue: null, priced: false });
      }
    }

    // Compute percentage share per holding
    const holdings: HoldingSnapshot[] = holdingsRaw.map((h) => ({
      ...h,
      percent:
        h.priced && h.usdValue !== null && totalValueUsd > 0
          ? Number(((h.usdValue / totalValueUsd) * 100).toFixed(4))
          : null,
    }));

    const snapshotDate = new Date().toISOString().slice(0, 10);
    await this.snapshotRepo.upsert(
      { userId, snapshotDate, totalValueUsd, holdings },
      ['userId', 'snapshotDate'],
    );
    const snapshot = await this.snapshotRepo.findOne({
      where: { userId, snapshotDate },
    });
    if (!snapshot) {
      throw new Error('Portfolio snapshot upsert did not return a saved row');
    }

    return {
      totalValueUsd,
      holdings,
      snapshotId: snapshot.id,
      createdAt: snapshot.createdAt,
    };
  }

  /**
   * Return the latest snapshot for a user without recomputing.
   * Throws if no snapshot exists yet (client should call GET /portfolio/value first).
   */
  async getLatestSnapshot(userId: string): Promise<PortfolioSnapshot> {
    const snapshot = await this.snapshotRepo.findOne({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    if (!snapshot) {
      throw new NotFoundException(
        'No portfolio snapshot found. Request POST /v2/portfolio/value to generate one.',
      );
    }
    return snapshot;
  }

  /**
   * Return a paginated history of snapshots so clients can chart portfolio
   * growth over time.
   */
  async getHistory(userId: string, limit = 30): Promise<PortfolioSnapshot[]> {
    return this.snapshotRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      // Clamped on both ends: TypeORM treats take: 0 as "no limit".
      take: Math.min(Math.max(limit, 1), 90),
    });
  }
}
