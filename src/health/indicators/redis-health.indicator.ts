import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../modules/redis/redis.constants';

export interface RedisHealthResult {
  status: 'up' | 'down' | 'not_configured';
  message?: string;
  responseTimeMs?: number;
}

@Injectable()
export class RedisHealthIndicator {
  private readonly logger = new Logger(RedisHealthIndicator.name);
  private readonly timeoutMs: number;

  constructor(@Inject(REDIS_CLIENT) private readonly client: Redis) {
    this.timeoutMs = parseInt(
      process.env.HEALTH_REDIS_TIMEOUT_MS ?? '3000',
      10,
    );
  }

  /**
   * Pings the shared Redis client with a short timeout.
   *
   * Reuses the application's single Redis connection instead of opening a new
   * client on every probe sheet. When `REDIS_URL` is unset the shared client
   * defaults to localhost, matching RedisModule/QueuesModule.
   */
  async isHealthy(): Promise<RedisHealthResult> {
    if (!this.client) {
      return {
        status: 'not_configured',
        message: 'Redis client is not available',
      };
    }

    const withTimeout = <T>(promise: Promise<T>, message: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), this.timeoutMs);
        promise.then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });

    const start = Date.now();

    try {
      if (this.client.status === 'wait') {
        await withTimeout(
          this.client.connect(),
          `Redis connection timed out after ${this.timeoutMs}ms`,
        );
      }

      const pong = await withTimeout(
        this.client.ping(),
        `Redis PING timed out after ${this.timeoutMs}ms`,
      );

      const responseTimeMs = Date.now() - start;

      if (pong !== 'PONG') {
        return {
          status: 'down',
          message: `Unexpected PING response: ${pong}`,
          responseTimeMs,
        };
      }

      return { status: 'up', responseTimeMs };
    } catch (error: any) {
      this.logger.error(`Redis health check failed: ${error.message}`);
      return {
        status: 'down',
        message: error.message,
      };
    }
  }
}
