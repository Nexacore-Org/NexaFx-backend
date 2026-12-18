import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { validateAuthenticatedUser, JwtPayload } from '../auth/authenticated-user';

function parseAllowedOrigins(raw?: string): string[] | boolean {
  if (!raw) return false;
  const origins = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return origins.length ? origins : false;
}

export const NOTIFICATION_EVENT = 'notification';

/**
 * WebSocket gateway for real‑time notification delivery.
 * Namespace: /notifications
 * CORS origin is taken from ALLOWED_ORIGINS env variable.
 */
@WebSocketGateway({
  cors: { origin: parseAllowedOrigins(process.env.ALLOWED_ORIGINS) },
  namespace: '/notifications',
})
export class NotificationsGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  constructor(
    private readonly jwtService: JwtService,
    private readonly usersService: UsersService,
  ) {}

  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger('NotificationsGateway');
  // Map of userId -> Set of sockets (supports multiple tabs)
  private static userSockets: Map<string, Set<Socket>> = new Map();

  /** Handle new socket connections */
  async handleConnection(client: Socket) {
    try {
      const token = client.handshake.auth?.token;
      if (!token) throw new Error('Missing token');
      const raw = token.startsWith('Bearer ') ? token.slice(7) : token;
      const payload = await this.jwtService.verifyAsync<JwtPayload & { exp?: number }>(raw);

      if (payload.authStage === 'partial_auth' || payload.isImpersonation) {
        throw new Error('Partial auth or impersonation token not allowed');
      }

      const user = await this.validateUser(payload);
      if (user.authStage === 'partial_auth' || user.isImpersonation) {
        throw new Error('Partial auth or impersonation token not allowed');
      }

      const userId = user.userId;
      const room = `user:${userId}`;
      await client.join(room);
      if (!NotificationsGateway.userSockets.has(userId)) {
        NotificationsGateway.userSockets.set(userId, new Set());
      }
      NotificationsGateway.userSockets.get(userId)!.add(client);

      // Disconnect when token expires
      if (payload.exp) {
        const msUntilExpiry = payload.exp * 1000 - Date.now();
        if (msUntilExpiry <= 0) {
          throw new Error('Token expired');
        }
        setTimeout(() => {
          try {
            client.disconnect(true);
          } catch {
            // ignore
          }
        }, msUntilExpiry);
      }

      this.logger.log(`Socket ${client.id} connected, joined ${room}`);
    } catch (err) {
      this.logger.warn(
        `Socket ${client.id} rejected: ${err instanceof Error ? err.message : String(err)}`,
      );
      client.disconnect(true);
    }
  }

  private async validateUser(payload: JwtPayload) {
    return validateAuthenticatedUser(this.usersService, payload);
  }

  /** Cleanup on disconnection */
  handleDisconnect(client: Socket) {
    for (const [
      userId,
      sockets,
    ] of NotificationsGateway.userSockets.entries()) {
      if (sockets.has(client)) {
        sockets.delete(client);
        if (sockets.size === 0) {
          NotificationsGateway.userSockets.delete(userId);
        }
        this.logger.log(`Socket ${client.id} disconnected from user:${userId}`);
        break;
      }
    }
  }

  /** Emit an event to a specific user (all their sockets) */
  sendToUser(userId: string, event: string, payload: any) {
    const room = `user:${userId}`;
    if (this.server) {
      this.server.to(room).emit(event, payload);
    } else {
      this.logger.warn('NotificationsGateway not initialized – cannot emit');
    }
  }

  /** Count active connections */
  static getActiveConnections(): number {
    let count = 0;
    for (const sockets of NotificationsGateway.userSockets.values()) {
      count += sockets.size;
    }
    return count;
  }
}
