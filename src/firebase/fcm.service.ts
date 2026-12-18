import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../users/user.entity';
import { getApps } from 'firebase-admin/app';
import { getMessaging, MulticastMessage } from 'firebase-admin/messaging';

@Injectable()
export class FCMService {
  private readonly logger = new Logger(FCMService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
  ) {}

  async sendPush(
    userId: string,
    title: string,
    body: string,
    data?: Record<string, any>,
  ): Promise<void> {
    try {
      const user = await this.userRepository.findOne({ where: { id: userId } });
      if (!user) {
        this.logger.warn(`User ${userId} not found, skipping push notification.`);
        return;
      }

      const tokens = Array.from(
        new Set([...(user.fcmTokens || []), user.fcmToken].filter(Boolean) as string[]),
      );

      if (tokens.length === 0) {
        this.logger.warn(`User ${userId} has no FCM token registered.`);
        return;
      }

      if (getApps().length === 0) {
        this.logger.warn(
          'Firebase Admin SDK is not initialized. Skipping push notification.',
        );
        return;
      }

      const stringifiedData: Record<string, string> = {};
      if (data) {
        for (const [key, value] of Object.entries(data)) {
          stringifiedData[key] =
            typeof value === 'string' ? value : JSON.stringify(value);
        }
      }

      const invalidTokens: string[] = [];
      for (let i = 0; i < tokens.length; i += 500) {
        const chunk = tokens.slice(i, i + 500);
        const message: MulticastMessage = {
          tokens: chunk,
          notification: { title, body },
          ...(Object.keys(stringifiedData).length > 0 ? { data: stringifiedData } : {}),
        };

        const response = await getMessaging().sendEachForMulticast(message);
        response.responses.forEach((resp, idx) => {
          if (!resp.success) {
            const token = chunk[idx];
            const code = resp.error?.code || '';
            const masked = token ? `${token.slice(0, 6)}...${token.slice(-4)}` : 'unknown';
            this.logger.warn(`Failed to send to token ${masked}: ${code || resp.error?.message || 'unknown error'}`);
            if (
              code === 'messaging/registration-token-not-registered' ||
              code === 'messaging/invalid-registration-token'
            ) {
              invalidTokens.push(token);
            }
          }
        });
      }

      if (invalidTokens.length > 0) {
        const invalidSet = new Set(invalidTokens);
        const nextTokens = (user.fcmTokens || []).filter((t) => !invalidSet.has(t));
        const nextPrimary = user.fcmToken && !invalidSet.has(user.fcmToken) ? user.fcmToken : nextTokens[0] ?? null;
        await this.userRepository.update({ id: userId }, {
          fcmTokens: nextTokens,
          fcmToken: nextPrimary as any,
        } as any);
      }

      this.logger.log(`Push notification processed for user ${userId} (${tokens.length} token(s))`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to send push notification to user ${userId}: ${errorMessage}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }
}
