import { Test, TestingModule } from '@nestjs/testing';
import {
  INestApplication,
  ValidationPipe,
  HttpStatus,
  VersioningType,
  UnauthorizedException,
} from '@nestjs/common';
import * as request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { ConfigService } from '@nestjs/config';
import { OAuthCodeService } from './oauth-code.service';
import { LoginDto } from './dto/login.dto';

jest.mock('./auth.service', () => ({
  AuthService: class AuthService {},
}));

describe('AuthController (validation & responses)', () => {
  let app: INestApplication;

  const mockAuthService = {
    login: jest.fn(),
    refreshAccessToken: jest.fn(),
    forgotPassword: jest.fn(),
  };

  let controller: AuthController;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mockAuthService },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: OAuthCodeService, useValue: {} },
      ],
    }).compile();

    controller = moduleRef.get<AuthController>(AuthController);
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('passes client IP and User-Agent to AuthService.login', async () => {
    const loginDto = Object.assign(new LoginDto(), {
      email: 'user@example.com',
      password: 'password123',
    });
    const req = {
      ip: '203.0.113.10',
      get: jest.fn().mockReturnValue('controller-test-agent'),
    };

    await controller.login(loginDto, req);

    expect(mockAuthService.login).toHaveBeenCalledWith(
      loginDto,
      '203.0.113.10',
      'controller-test-agent',
    );
  });

  it('returns 400 for empty body', () => {
    return request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({})
      .expect(HttpStatus.BAD_REQUEST);
  });

  it('returns 401 when AuthService throws UnauthorizedException', () => {
    mockAuthService.refreshAccessToken.mockImplementationOnce(() => {
      throw new UnauthorizedException();
    });

    return request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: 'expired-token' })
      .expect(HttpStatus.UNAUTHORIZED);
  });

  it('returns 200 with access token when AuthService succeeds', () => {
    mockAuthService.refreshAccessToken.mockResolvedValueOnce({
      accessToken: 'new-token',
      expiresIn: 3600,
    });

    return request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: 'valid-token' })
      .expect(HttpStatus.OK)
      .expect((res) => {
        if (!res.body.accessToken) throw new Error('missing accessToken');
      });
  });

  it('passes client IP and user agent to forgot-password', async () => {
    mockAuthService.forgotPassword.mockResolvedValueOnce({
      message: 'If an account exists, instructions have been sent.',
    });

    await request(app.getHttpServer())
      .post('/v1/auth/forgot-password')
      .set('User-Agent', 'auth-controller-test')
      .send({ email: 'person@example.com' })
      .expect(HttpStatus.OK);

    expect(mockAuthService.forgotPassword).toHaveBeenCalledWith(
      { email: 'person@example.com' },
      expect.any(String),
      'auth-controller-test',
    );
  });
});
