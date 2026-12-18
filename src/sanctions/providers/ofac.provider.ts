import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { firstValueFrom } from 'rxjs';
import { OfacEntry } from '../entities/ofac-entry.entity';
import {
  WatchlistProvider,
  WatchlistScreenResult,
  WatchlistMatch,
  ScreeningQuery,
} from '../interfaces/watchlist-provider.interface';

@Injectable()
export class OfacProvider implements WatchlistProvider {
  readonly name = 'OFAC';
  private readonly logger = new Logger(OfacProvider.name);
  private readonly SDN_CSV_URL =
    'https://www.treasury.gov/ofac/downloads/sdn.csv';
  private readonly ALT_CSV_URL =
    'https://www.treasury.gov/ofac/downloads/alt.csv';
  private readonly MIN_SDN_ENTRIES = 1000;

  constructor(
    private readonly httpService: HttpService,
    @InjectRepository(OfacEntry)
    private readonly ofacRepo: Repository<OfacEntry>,
  ) {}

  async screen(query: ScreeningQuery): Promise<WatchlistScreenResult> {
    // A table that has never synced proves nothing about a user, so it must not
    // be reported as "no match".
    if ((await this.ofacRepo.count()) === 0) {
      this.logger.warn('OFAC list is empty — cannot screen against it');
      return { matches: [], failed: true };
    }

    const normalizedQuery = this.normalize(query.fullName);
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);

    if (tokens.length === 0) return { matches: [], failed: false };

    const qb = this.ofacRepo.createQueryBuilder('e');
    const tokenClauses: string[] = [];
    const params: Record<string, string> = { fullQuery: normalizedQuery };

    tokens.forEach((token, idx) => {
      const key = `pattern${idx}`;
      params[key] = `%${token}%`;
      tokenClauses.push(
        `(e."normalizedName" ILIKE :${key} OR array_to_string(e.aliases, ' ') ILIKE :${key})`,
      );
    });

    const entries = await qb
      .where(tokenClauses.join(' OR '), params)
      .orderBy('similarity(e."normalizedName", :fullQuery)', 'DESC')
      .addOrderBy('similarity(array_to_string(e.aliases, \' \'), :fullQuery)', 'DESC')
      .limit(200)
      .getMany();

    const matches: WatchlistMatch[] = [];

    for (const entry of entries) {
      const score = this.fuzzyScore(
        normalizedQuery,
        entry.normalizedName,
        entry.aliases ?? [],
      );
      if (score >= 30) {
        matches.push({
          entityId: entry.id,
          name: entry.sdnName,
          score,
          matchType: 'NAME',
          datasets: ['us_ofac_sdn'],
          isPep: false,
        });
      }
    }

    return {
      matches: matches.sort((a, b) => b.score - a.score).slice(0, 10),
      failed: false,
    };
  }

  async syncFromTreasury(): Promise<number> {
    this.logger.log('Starting OFAC SDN & ALT list sync from Treasury');

    let sdnCsv: string;
    let altCsv = '';

    try {
      const sdnResponse = await firstValueFrom(
        this.httpService.get<string>(this.SDN_CSV_URL, {
          responseType: 'text',
          timeout: 60000,
        }),
      );
      sdnCsv = sdnResponse.data;
    } catch (error) {
      this.logger.error(
        `Failed to download OFAC SDN list: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }

    try {
      const altResponse = await firstValueFrom(
        this.httpService.get<string>(this.ALT_CSV_URL, {
          responseType: 'text',
          timeout: 60000,
        }),
      );
      altCsv = altResponse.data;
    } catch (error) {
      this.logger.warn(
        `Failed to download OFAC ALT list (continuing without aliases): ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const aliasesByEntNum = this.parseAltCsv(altCsv);
    const entries = this.parseCsv(sdnCsv, aliasesByEntNum);
    this.logger.log(
      `Parsed ${entries.length} OFAC entries (${aliasesByEntNum.size} entities with aliases)`,
    );

    if (entries.length < this.MIN_SDN_ENTRIES) {
      throw new Error(
        `OFAC sync aborted: parsed only ${entries.length} entries (minimum required: ${this.MIN_SDN_ENTRIES})`,
      );
    }

    await this.ofacRepo.manager.transaction(async (manager) => {
      const txRepo = manager.getRepository(OfacEntry);
      await txRepo.clear();
      await txRepo.save(entries, { chunk: 500 });
    });

    this.logger.log(`OFAC sync complete: ${entries.length} entries stored`);
    return entries.length;
  }

  private cleanField(raw: string | undefined): string | null {
    const value = (raw ?? '').replace(/^"|"$/g, '').trim();
    if (!value || value === '-0-') return null;
    return value;
  }

  private parseAltCsv(csv: string): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (!csv) return map;

    const lines = csv.split('\n').filter((l) => l.trim());
    for (const line of lines) {
      const cols = this.splitCsvLine(line);
      if (cols.length < 4) continue;

      const entNum = this.cleanField(cols[0]);
      const altName = this.cleanField(cols[3]);
      if (!entNum || !altName) continue;

      const existing = map.get(entNum);
      if (existing) {
        if (!existing.includes(altName)) existing.push(altName);
      } else {
        map.set(entNum, [altName]);
      }
    }

    return map;
  }

  private parseCsv(
    csv: string,
    aliasesByEntNum: Map<string, string[]> = new Map(),
  ): Partial<OfacEntry>[] {
    const lines = csv.split('\n').filter((l) => l.trim());
    const entries: Partial<OfacEntry>[] = [];

    for (const line of lines) {
      const cols = this.splitCsvLine(line);
      if (cols.length < 2) continue;

      const entNum = this.cleanField(cols[0]);
      const sdnName = this.cleanField(cols[1]);
      if (!sdnName) continue;

      entries.push({
        sdnName,
        normalizedName: this.normalize(sdnName),
        sdnType: this.cleanField(cols[2]),
        program: this.cleanField(cols[3]),
        title: this.cleanField(cols[4]),
        remarks: this.cleanField(cols[11]),
        aliases: entNum ? (aliasesByEntNum.get(entNum) ?? []) : [],
      });
    }

    return entries;
  }

  private splitCsvLine(line: string): string[] {
    const result: string[] = [];
    let current = '';
    let inQuotes = false;

    for (const ch of line) {
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    result.push(current);
    return result;
  }

  private normalize(name: string): string {
    return name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private fuzzyScore(query: string, target: string, aliases: string[]): number {
    const candidates = [target, ...aliases.map((a) => this.normalize(a))];
    let best = 0;

    for (const candidate of candidates) {
      const score = this.tokenOverlapScore(query, candidate);
      if (score > best) best = score;
    }

    return best;
  }

  private tokenOverlapScore(a: string, b: string): number {
    const tokensA = new Set(a.split(/\s+/).filter(Boolean));
    const tokensB = new Set(b.split(/\s+/).filter(Boolean));

    if (tokensA.size === 0 || tokensB.size === 0) return 0;

    let overlap = 0;
    for (const t of tokensA) {
      if (tokensB.has(t)) overlap++;
    }

    const precision = overlap / tokensA.size;
    const recall = overlap / tokensB.size;

    if (precision + recall === 0) return 0;
    const f1 = (2 * precision * recall) / (precision + recall);
    return Math.round(f1 * 100);
  }
}
