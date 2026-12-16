import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { EMAIL_QUEUE } from '../../modules/queues/queue.constants';

export interface BullMQHealthResult {
  status: 'up' | 'down' | 'not_configured';
  message?: string;
  responseTimeMs?: number;
}

/**
 * BullMQ health indicator.
 *
 * BullMQ queues run on top of Redis.  Rather than opening a new connection,
 * this indicator pings the connection already owned by the registered queue.
 */
@Injectable()
export class BullMQHealthIndicator {
  private readonly logger = new Logger(BullMQHealthIndicator.name);
  private readonly timeoutMs: number;

  constructor(@InjectQueue(EMAIL_QUEUE) private readonly queue: Queue) {
    this.timeoutMs = parseInt(
      process.env.HEALTH_BULLMQ_TIMEOUT_MS ?? '3000',
      10,
    );
  }

  async isHealthy(): Promise<BullMQHealthResult> {
    if (!this.queue) {
      return {
        status: 'not_configured',
        message: 'BullMQ queue connection is not available',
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
      const client = await withTimeout(
        this.queue.client as Promise<{ ping: () => Promise<string> }>,
        `BullMQ Redis connection timed out after ${this.timeoutMs}ms`,
      );

      const pong = await withTimeout(
        client.ping(),
        `BullMQ Redis PING timed out after ${this.timeoutMs}ms`,
      );

      const responseTimeMs = Date.now() - start;

      if (pong !== 'PONG') {
        return {
          status: 'down',
          message: `Unexpected PING response from BullMQ Redis: ${pong}`,
          responseTimeMs,
        };
      }

      return { status: 'up', responseTimeMs };
    } catch (error: any) {
      this.logger.error(`BullMQ health check failed: ${error.message}`);
      return {
        status: 'down',
        message: error.message,
      };
    }
  }
}
