import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { UseGuards, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { UsersService } from '../users/users.service';
import { WsJwtGuard } from './ws-jwt.guard';
import {
  validateAuthenticatedUser,
  type JwtPayload,
} from '../auth/authenticated-user';

// #700: connection/subscription limits for the public rate feed.
const MAX_CONNECTIONS = Number(process.env.RATE_WS_MAX_CONNECTIONS ?? 500);
const MAX_CONNECTIONS_PER_USER = Number(
  process.env.RATE_WS_MAX_CONNECTIONS_PER_USER ?? 5,
);
const MAX_SUBSCRIPTIONS_PER_CONNECTION = 5;

@WebSocketGateway({
  namespace: '/rates',
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:3001',
    credentials: true,
  },
})
@UseGuards(WsJwtGuard)
export class RatesGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RatesGateway.name);
  private connectionCount = 0;
  private readonly userConnectionCount = new Map<string, number>();

  constructor(
    private readonly service: ExchangeRatesService,
    private readonly jwtService: JwtService,
    private readonly usersService: UsersService,
  ) {}

  /**
   * #1723: Authenticate the socket at connection time before incrementing
   * connectionCount. Anonymous sockets are disconnected immediately and never
   * counted, preventing a trivial unauthenticated DoS on the rate feed.
   */
  async handleConnection(client: Socket) {
    // Authenticate first — reject before counting.
    const rawToken = client.handshake.auth?.token as string | undefined;
    const token = rawToken?.startsWith('Bearer ')
      ? rawToken.slice(7)
      : rawToken;

    if (!token) {
      client.emit('error', { message: 'Unauthorized' });
      client.disconnect(true);
      return;
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
      if (payload.authStage === 'partial_auth') {
        throw new Error('Two-factor verification required');
      }
      const user = await validateAuthenticatedUser(this.usersService, payload);
      client.data.user = user;
    } catch {
      client.emit('error', { message: 'Unauthorized' });
      client.disconnect(true);
      return;
    }

    // Global connection cap.
    if (this.connectionCount >= MAX_CONNECTIONS) {
      client.emit('error', { message: 'Rate feed connection limit reached' });
      client.disconnect(true);
      return;
    }

    // Per-user connection cap.
    const userId: string = (client.data.user as { userId: string }).userId;
    const userCount = this.userConnectionCount.get(userId) ?? 0;
    if (userCount >= MAX_CONNECTIONS_PER_USER) {
      client.emit('error', { message: 'Per-user rate feed connection limit reached' });
      client.disconnect(true);
      return;
    }

    this.connectionCount += 1;
    this.userConnectionCount.set(userId, userCount + 1);
  }

  handleDisconnect(client: Socket) {
    const user = client.data?.user as { userId?: string } | undefined;
    const userId = user?.userId;
    if (userId) {
      const prev = this.userConnectionCount.get(userId) ?? 0;
      const next = prev - 1;
      if (next <= 0) {
        this.userConnectionCount.delete(userId);
      } else {
        this.userConnectionCount.set(userId, next);
      }
      // Only decrement global count when we had authenticated and counted the
      // socket (data.user is set only after a successful auth).
      this.connectionCount = Math.max(0, this.connectionCount - 1);
    }
  }

  afterInit() {
    this.logger.log('RatesGateway initialized');
    this.service.rateUpdates$.subscribe((data) => {
      const roomName = `rate:${data.from}:${data.to}`;
      this.server.to(roomName).emit('rate_update', data);
      this.logger.debug(`Emitted rate_update for ${roomName}`);
    });
  }

  @SubscribeMessage('subscribe')
  async handleSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { from: string; to: string },
  ) {
    const from = data?.from?.toUpperCase();
    const to = data?.to?.toUpperCase();

    if (!from || !to) {
      client.emit('error', {
        message: 'Currency "from" and "to" are required',
      });
      return;
    }

    // #700: cap subscriptions per connection. The client is always in its own
    // id room, so subscribed pairs = rooms.size - 1.
    if (client.rooms.size - 1 >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      client.emit('error', {
        message: `A connection may subscribe to at most ${MAX_SUBSCRIPTIONS_PER_CONNECTION} pairs`,
      });
      return;
    }

    try {
      await this.service.validateCurrencyPair(from, to);
      const roomName = `rate:${from}:${to}`;
      await client.join(roomName);
      this.logger.log(`Client ${client.id} subscribed to ${roomName}`);
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn(`Subscription failed for ${from}/${to}: ${err.message}`);
      client.emit('error', { message: `Invalid currency pair: ${from}/${to}` });
    }
  }

  @SubscribeMessage('unsubscribe')
  async handleUnsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { from: string; to: string },
  ) {
    const from = data?.from?.toUpperCase();
    const to = data?.to?.toUpperCase();

    if (!from || !to) return;

    const roomName = `rate:${from}:${to}`;
    await client.leave(roomName);
    this.logger.log(`Client ${client.id} unsubscribed from ${roomName}`);
  }
}
