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
import { User } from '../../src/users/user.entity';

describe('Vaults (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let jwt: JwtService;
  let userToken: string;
  let otherUserToken: string;

  const payload = (response: request.Response) =>
    response.body?.data ?? response.body;
  const tokenFor = (user: { id: string; email: string }) =>
    jwt.sign({ sub: user.id, email: user.email, role: 'USER' });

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
      email: 'vault-owner@example.com',
    });
    const otherUser = await seedTestUser(dataSource, {
      email: 'vault-other@example.com',
    });
    await dataSource.getRepository(User).update(user.id, {
      balances: { XLM: 100 },
    });
    userToken = tokenFor(user);
    otherUserToken = tokenFor(otherUser);
  });

  it('creates a vault, deposits funds, and returns it in the authenticated list', async () => {
    const createResponse = await request(app.getHttpServer())
      .post('/v1/vaults')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        name: 'Emergency fund',
        currency: 'XLM',
        targetAmount: 100,
        unlockAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      })
      .expect(201);
    const vault = payload(createResponse);

    const depositResponse = await request(app.getHttpServer())
      .post(`/v1/vaults/${vault.id}/deposit`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ amount: 25 })
      .expect(201);
    expect(payload(depositResponse)).toMatchObject({
      id: vault.id,
      currentBalance: '25',
    });

    const listResponse = await request(app.getHttpServer())
      .get('/v1/vaults')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(payload(listResponse)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: vault.id })]),
    );

    const user = await dataSource
      .getRepository(User)
      .findOneByOrFail({ id: vault.userId });
    expect(user.balances.XLM).toBe(75);
  });

  it('requires authentication and does not expose another user’s vault', async () => {
    const createResponse = await request(app.getHttpServer())
      .post('/v1/vaults')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        name: 'Private vault',
        currency: 'XLM',
        targetAmount: 50,
        unlockAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      })
      .expect(201);
    const vaultId = payload(createResponse).id as string;

    await request(app.getHttpServer()).get('/v1/vaults').expect(401);
    await request(app.getHttpServer())
      .get(`/v1/vaults/${vaultId}`)
      .set('Authorization', `Bearer ${otherUserToken}`)
      .expect(404);
  });
});
