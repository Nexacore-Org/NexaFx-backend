import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { createTestApp } from '../helpers/app.helper';
import {
  cleanDatabase,
  seedTestUser,
  setupTestDatabase,
  teardownTestDatabase,
} from '../helpers/db.helper';
import { BalanceSnapshot } from '../../src/analytics/entities/balance-snapshot.entity';
import {
  ExportFormat,
  ExportJobStatus,
  ReportExportJob,
} from '../../src/analytics/entities/report-export-job.entity';

describe('Analytics repositories (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let userId: string;

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.get(DataSource);
    await setupTestDatabase(dataSource);
  }, 120000);

  afterAll(async () => {
    if (app) await app.close();
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase(dataSource);
    const user = await seedTestUser(dataSource, {
      email: 'analytics-repositories@example.com',
    });
    userId = user.id;
  });

  it('inserts export jobs and balance snapshots through TypeORM repositories', async () => {
    const exportJobRepository = dataSource.getRepository(ReportExportJob);
    const snapshotRepository = dataSource.getRepository(BalanceSnapshot);

    const job = await exportJobRepository.save(
      exportJobRepository.create({
        userId,
        format: ExportFormat.CSV,
        status: ExportJobStatus.PENDING,
        fromDate: new Date('2026-01-01T00:00:00Z'),
        toDate: new Date('2026-01-31T23:59:59Z'),
      }),
    );
    const snapshot = await snapshotRepository.save(
      snapshotRepository.create({
        userId,
        balances: { XLM: 25 },
        snapshotDate: '2026-01-31',
      }),
    );

    await expect(
      exportJobRepository.findOneByOrFail({ id: job.id }),
    ).resolves.toMatchObject({ userId, format: ExportFormat.CSV });
    await expect(
      snapshotRepository.findOneByOrFail({ id: snapshot.id }),
    ).resolves.toMatchObject({
      userId,
      snapshotDate: '2026-01-31',
      balances: { XLM: 25 },
    });
  });
});
