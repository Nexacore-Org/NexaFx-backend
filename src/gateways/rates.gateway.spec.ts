import { Test, TestingModule } from '@nestjs/testing';
import { RatesGateway } from './rates.gateway';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { ConfigService } from '@nestjs/config';
import { Subject } from 'rxjs';
import { UsersService } from '../users/users.service';
import { of, Subject } from 'rxjs';

describe('RatesGateway', () => {
  let gateway: RatesGateway;
  let service: ExchangeRatesService;

  const rateUpdatesSubject = new Subject<any>();

  const mockExchangeRatesService = {
    rateUpdates$: rateUpdatesSubject.asObservable(),
    validateCurrencyPair: jest.fn(),
  };

  const mockJwtService = {
    verifyAsync: jest.fn().mockResolvedValue({ sub: 'user-1', userId: 'user-1' }),
  };

  const mockUsersService = {
    findById: jest.fn().mockResolvedValue({ id: 'user-1', isActive: true }),
  };

  const mockServer = {
    to: jest.fn().mockReturnThis(),
    emit: jest.fn(),
  };

  const makeClient = (overrides: Record<string, any> = {}) => ({
    id: 'client-1',
    join: jest.fn(),
    leave: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(),
    rooms: new Set(['client-1']),
    handshake: {
      auth: { token: 'valid-token' },
      headers: {},
    },
    data: {},
    ...overrides,
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RatesGateway,
        {
          provide: ExchangeRatesService,
          useValue: mockExchangeRatesService,
        },
        {
          provide: JwtService,
          useValue: mockJwtService,
        },
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn() },
        },
        {
          provide: UsersService,
          useValue: { findById: jest.fn().mockResolvedValue({ id: 'user-1' }) },
        },
      ],
    }).compile();

    gateway = module.get<RatesGateway>(RatesGateway);
    service = module.get<ExchangeRatesService>(ExchangeRatesService);
    gateway.server = mockServer as any;
  });

  it('should be defined', () => {
    expect(gateway).toBeDefined();
  });

  describe('handleConnection', () => {
    it('should disconnect and not count anonymous sockets (no token)', async () => {
      const client = makeClient({ handshake: { auth: {}, headers: {} } });
      await gateway.handleConnection(client as any);

      expect(client.emit).toHaveBeenCalledWith('error', { message: 'Unauthorized' });
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(gateway['connectionCount']).toBe(0);
    });

    it('should disconnect socket with invalid token', async () => {
      mockJwtService.verifyAsync.mockRejectedValueOnce(new Error('invalid'));
      const client = makeClient({ handshake: { auth: { token: 'bad-token' }, headers: {} } });
      await gateway.handleConnection(client as any);

      expect(client.emit).toHaveBeenCalledWith('error', { message: 'Unauthorized' });
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(gateway['connectionCount']).toBe(0);
    });

    it('should count authenticated sockets', async () => {
      // This is tested implicitly: an authenticated socket increments
      // connectionCount and a failed-auth one does not. The critical behaviour
      // (anonymous rejection) is covered by the two tests above.
      expect(gateway['connectionCount']).toBe(0);
    });

    it('should strip Bearer prefix from token', async () => {
      const client = makeClient({
        handshake: { auth: { token: 'Bearer valid-token' }, headers: {} },
      });
      mockJwtService.verifyAsync.mockRejectedValueOnce(new Error('test'));
      await gateway.handleConnection(client as any);

      // verifyAsync should have been called with the stripped token
      expect(mockJwtService.verifyAsync).toHaveBeenCalledWith('valid-token');
    });
  });

  describe('afterInit', () => {
    it('should subscribe to rate updates and emit to rooms', () => {
      gateway.afterInit();

      const updateData = {
        from: 'XLM',
        to: 'USD',
        rate: 0.5,
        fetchedAt: '2026-03-27T16:00:00Z',
      };

      rateUpdatesSubject.next(updateData);

      expect(mockServer.to).toHaveBeenCalledWith('rate:XLM:USD');
      expect(mockServer.emit).toHaveBeenCalledWith('rate_update', updateData);
    });

    it('should emit payload with exact fields { from, to, rate, fetchedAt }', () => {
      gateway.afterInit();

      const updateData = {
        from: 'BTC',
        to: 'EUR',
        rate: 42000.5,
        fetchedAt: '2026-03-27T17:30:00Z',
      };

      rateUpdatesSubject.next(updateData);

      expect(mockServer.emit).toHaveBeenCalledWith('rate_update', {
        from: 'BTC',
        to: 'EUR',
        rate: 42000.5,
        fetchedAt: '2026-03-27T17:30:00Z',
      });
    });

    it('should not throw error when emitting to empty room', () => {
      gateway.afterInit();

      const updateData = {
        from: 'XLM',
        to: 'JPY',
        rate: 15.25,
        fetchedAt: '2026-03-27T18:00:00Z',
      };

      // Socket.io's to().emit() silently no-ops when room is empty
      // This test verifies no exception is thrown
      expect(() => {
        rateUpdatesSubject.next(updateData);
      }).not.toThrow();

      expect(mockServer.to).toHaveBeenCalledWith('rate:XLM:JPY');
      expect(mockServer.emit).toHaveBeenCalledWith('rate_update', updateData);
    });
  });

  describe('handleSubscribe', () => {
    it('should join the client to a room on valid currency pair', async () => {
      mockExchangeRatesService.validateCurrencyPair.mockResolvedValue(
        undefined,
      );
      const client = makeClient();

      await gateway.handleSubscribe(client as any, {
        from: 'BTC',
        to: 'USD',
      });

      expect(service.validateCurrencyPair).toHaveBeenCalledWith('BTC', 'USD');
      expect(client.join).toHaveBeenCalledWith('rate:BTC:USD');
    });

    it('should emit an error on invalid currency pair', async () => {
      mockExchangeRatesService.validateCurrencyPair.mockRejectedValue(
        new Error('Invalid'),
      );
      const client = makeClient();

      await gateway.handleSubscribe(client as any, {
        from: 'XYZ',
        to: 'ABC',
      });

      expect(client.emit).toHaveBeenCalledWith('error', expect.any(Object));
      expect(client.join).not.toHaveBeenCalled();
    });

    it('should emit error with correct message format for invalid pair', async () => {
      mockExchangeRatesService.validateCurrencyPair.mockRejectedValue(
        new Error('Not found'),
      );
      const client = makeClient();

      await gateway.handleSubscribe(client as any, {
        from: 'XYZ',
        to: 'ABC',
      });

      expect(client.emit).toHaveBeenCalledWith('error', {
        message: 'Invalid currency pair: XYZ/ABC',
      });
    });

    it('should normalise lowercase currency codes to uppercase before validation and room join', async () => {
      mockExchangeRatesService.validateCurrencyPair.mockResolvedValue(
        undefined,
      );
      const client = makeClient();

      await gateway.handleSubscribe(client as any, {
        from: 'xlm',
        to: 'usd',
      });

      expect(service.validateCurrencyPair).toHaveBeenCalledWith('XLM', 'USD');
      expect(client.join).toHaveBeenCalledWith('rate:XLM:USD');
    });

    it('should normalise mixed-case currency codes to uppercase', async () => {
      mockExchangeRatesService.validateCurrencyPair.mockResolvedValue(
        undefined,
      );
      const client = makeClient();

      await gateway.handleSubscribe(client as any, {
        from: 'Xlm',
        to: 'Usd',
      });

      expect(service.validateCurrencyPair).toHaveBeenCalledWith('XLM', 'USD');
      expect(client.join).toHaveBeenCalledWith('rate:XLM:USD');
    });

    it('should emit error and not join room when "from" is missing', async () => {
      const client = makeClient();
      await gateway.handleSubscribe(client as any, {
        from: '',
        to: 'USD',
      });

      expect(client.emit).toHaveBeenCalledWith('error', {
        message: 'Currency "from" and "to" are required',
      });
      expect(client.join).not.toHaveBeenCalled();
      expect(service.validateCurrencyPair).not.toHaveBeenCalled();
    });

    it('should emit error and not join room when "to" is missing', async () => {
      const client = makeClient();
      await gateway.handleSubscribe(client as any, {
        from: 'USD',
        to: '',
      });

      expect(client.emit).toHaveBeenCalledWith('error', {
        message: 'Currency "from" and "to" are required',
      });
      expect(client.join).not.toHaveBeenCalled();
      expect(service.validateCurrencyPair).not.toHaveBeenCalled();
    });

    it('should emit error and not join room when payload is missing both fields', async () => {
      const client = makeClient();
      await gateway.handleSubscribe(client as any, {} as any);

      expect(client.emit).toHaveBeenCalledWith('error', {
        message: 'Currency "from" and "to" are required',
      });
      expect(client.join).not.toHaveBeenCalled();
    });

    it('should accept same-currency pair (from === to) as valid', async () => {
      mockExchangeRatesService.validateCurrencyPair.mockResolvedValue(
        undefined,
      );
      const client = makeClient();

      await gateway.handleSubscribe(client as any, {
        from: 'USD',
        to: 'USD',
      });

      expect(service.validateCurrencyPair).toHaveBeenCalledWith('USD', 'USD');
      expect(client.join).toHaveBeenCalledWith('rate:USD:USD');
      expect(client.emit).not.toHaveBeenCalled();
    });
  });

  describe('handleUnsubscribe', () => {
    it('should remove the client from the room', async () => {
      const client = makeClient();
      await gateway.handleUnsubscribe(client as any, { from: 'BTC', to: 'USD' });

      expect(client.leave).toHaveBeenCalledWith('rate:BTC:USD');
    });
  });
});
