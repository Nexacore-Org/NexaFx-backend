import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { createTestApp } from '../helpers/app.helper';
import {
  cleanDatabase,
  seedTestUser,
  setupTestDatabase,
} from '../helpers/db.helper';
import { User, UserKycTier } from '../../src/users/user.entity';
import { CreditScoringService } from '../../src/loans/credit-scoring.service';

describe('Loans (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let jwt: JwtService;
  let userToken: string;
  let adminToken: string;
  let scoreSpy: jest.SpyInstance;

  const payload = (response: request.Response) =>
    response.body?.data ?? response.body;
  const tokenFor = (id: string, email: string, role: string) =>
    jwt.sign({ sub: id, email, role });

  beforeAll(async () => {
    app = await createTestApp();
    dataSource = app.get(DataSource);
    jwt = app.get(JwtService);
    await setupTestDatabase(dataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase(dataSource);
    const user = await seedTestUser(dataSource, {
      email: 'loan-borrower@example.com',
    });
    const admin = await seedTestUser(dataSource, {
      email: 'loan-admin@example.com',
      role: 'ADMIN',
    });
    await dataSource.getRepository(User).update(user.id, {
      kycTier: UserKycTier.ENHANCED,
      balances: { XLM: 0 },
    });
    userToken = tokenFor(user.id, user.email, 'USER');
    adminToken = tokenFor(admin.id, admin.email, 'ADMIN');
    scoreSpy = jest
      .spyOn(app.get(CreditScoringService), 'score')
      .mockResolvedValue(80);
  });

  afterEach(() => {
    scoreSpy?.mockRestore();
  });

  it('applies, approves, lists, and repays a loan through the v2 routes', async () => {
    const applicationResponse = await request(app.getHttpServer())
      .post('/v2/loans/apply')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ requestedAmount: 100, termDays: 30 })
      .expect(201);
    const application = payload(applicationResponse);
    expect(application.status).toBe('PENDING');

    const listResponse = await request(app.getHttpServer())
      .get('/v2/loans')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(payload(listResponse)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: application.id })]),
    );

    const adminListResponse = await request(app.getHttpServer())
      .get('/v2/admin/loans?page=1&limit=10')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(payload(adminListResponse).data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: application.id })]),
    );

    await request(app.getHttpServer())
      .patch(`/v2/admin/loans/${application.id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ approvedAmount: 100, interestRatePercent: 0 })
      .expect(200);

    const repaymentResponse = await request(app.getHttpServer())
      .post(`/v2/loans/${application.id}/repay`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ amount: 100 })
      .expect(201);
    expect(payload(repaymentResponse)).toMatchObject({
      amountApplied: 100,
      message: 'Repayment recorded successfully',
    });

    const detailResponse = await request(app.getHttpServer())
      .get(`/v2/loans/${application.id}`)
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(payload(detailResponse).status).toBe('REPAID');
  });

  it('requires authentication and validates admin pagination query parameters', async () => {
    await request(app.getHttpServer()).get('/v2/loans').expect(401);

    await request(app.getHttpServer())
      .get('/v2/admin/loans?page=2&limit=101')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);

    await request(app.getHttpServer())
      .get('/v1/v2/loans')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(404);

    await request(app.getHttpServer())
      .get('/v2/portfolio/history?limit=1')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/v1/v2/portfolio/history?limit=1')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(404);
  });
});
