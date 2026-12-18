import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import {
  validateAuthenticatedUser,
  type JwtPayload,
} from '../auth/authenticated-user';

interface ConnectedUser {
  socketId: string;
  lastSeen: Date;
}

@WebSocketGateway({
  namespace: '/messages',
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:3001',
    credentials: true,
  },
})
export class MessagingGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(MessagingGateway.name);
  private readonly connectedUsers = new Map<string, ConnectedUser>();

  constructor(
    private readonly jwtService: JwtService,
    private readonly usersService: UsersService,
  ) {}

  afterInit() {
    this.logger.log('MessagingGateway initialized');
  }

  /**
   * #1723: Authenticate at connection time so client.data.user is populated
   * before handleConnection body runs. Unauthenticated sockets are
   * disconnected immediately.
   */
  async handleConnection(client: Socket) {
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
      client.data.user = await validateAuthenticatedUser(
        this.usersService,
        payload,
      );
    } catch {
      client.emit('error', { message: 'Unauthorized' });
      client.disconnect(true);
      return;
    }

    const userId: string = (client.data.user as { userId: string }).userId;
    await client.join(`user:${userId}`);
    this.connectedUsers.set(userId, {
      socketId: client.id,
      lastSeen: new Date(),
    });
    this.logger.debug(
      `User ${userId} connected to messaging (socket: ${client.id})`,
    );
  }

  handleDisconnect(client: Socket) {
    const payload = client.data.user as { userId?: string } | undefined;
    const userId = payload?.userId;
    if (userId) {
      const entry = this.connectedUsers.get(userId);
      if (entry?.socketId === client.id) {
        entry.lastSeen = new Date();
        this.logger.debug(`User ${userId} disconnected from messaging`);
      }
    }
  }

  emitMessageNew(recipientId: string, message: unknown) {
    this.server.to(`user:${recipientId}`).emit('message.new', message);
  }

  isUserOnline(userId: string): boolean {
    const entry = this.connectedUsers.get(userId);
    if (!entry) return false;
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    return entry.lastSeen > fiveMinAgo;
  }
}
