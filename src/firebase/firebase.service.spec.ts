import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { FirebaseService } from './firebase.service';

// FirebaseService imports from 'firebase-admin/app' and 'firebase-admin/messaging',
// so we mock those modules directly (not the umbrella 'firebase-admin' package).
jest.mock('firebase-admin/app', () => ({
  initializeApp: jest.fn(),
  getApps: jest.fn().mockReturnValue([]),
  cert: jest.fn().mockReturnValue('mock-cert'),
}));

const mockSendEachForMulticast = jest.fn().mockResolvedValue({
  successCount: 1,
  failureCount: 0,
  responses: [{ success: true }],
});

jest.mock('firebase-admin/messaging', () => ({
  getMessaging: jest.fn().mockReturnValue({
    sendEachForMulticast: mockSendEachForMulticast,
  }),
}));

describe('FirebaseService', () => {
  let service: FirebaseService;
  let configService: jest.Mocked<ConfigService>;

  beforeEach(async () => {
    // Reset modules so each test gets a fresh initialized state.
    jest.clearAllMocks();

    // getApps returns [] so initializeApp is called each time.
    const { getApps } = jest.requireMock('firebase-admin/app');
    (getApps as jest.Mock).mockReturnValue([]);

    configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'FIREBASE_PROJECT_ID') return 'test-project';
        if (key === 'FIREBASE_CLIENT_EMAIL') return 'test@test.com';
        if (key === 'FIREBASE_PRIVATE_KEY') return 'test-private-key';
        return null;
      }),
    } as unknown as jest.Mocked<ConfigService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FirebaseService,
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get<FirebaseService>(FirebaseService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should initialise Firebase and call sendEachForMulticast', async () => {
    service.onModuleInit();

    const { initializeApp } = jest.requireMock('firebase-admin/app');
    expect(initializeApp).toHaveBeenCalled();

    const tokens = ['token-123'];
    const title = 'Test Title';
    const body = 'Test Body';

    await service.sendToTokens(tokens, title, body);

    expect(mockSendEachForMulticast).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens,
        notification: { title, body },
      }),
    );
  });

  it('should include data payload when provided', async () => {
    service.onModuleInit();

    const tokens = ['token-456'];
    const title = 'Alert';
    const body = 'Something happened';
    const data = { txId: 'abc-123' };

    await service.sendToTokens(tokens, title, body, data);

    expect(mockSendEachForMulticast).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens,
        notification: { title, body },
        data,
      }),
    );
  });

  it('should not call sendEachForMulticast when tokens list is empty', async () => {
    service.onModuleInit();
    await service.sendToTokens([], 'Title', 'Body');
    expect(mockSendEachForMulticast).not.toHaveBeenCalled();
  });
});
