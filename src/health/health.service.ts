import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RedisHealthIndicator } from './indicators/redis-health.indicator';
import { StellarHealthIndicator } from './indicators/stellar-health.indicator';
import { BullMQHealthIndicator } from './indicators/bullmq-health.indicator';
import { MailgunHealthIndicator } from './indicators/mailgun-health.indicator';

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly redisHealthIndicator: RedisHealthIndicator,
    private readonly stellarHealthIndicator: StellarHealthIndicator,
    private readonly bullmqHealthIndicator: BullMQHealthIndicator,
    private readonly mailgunHealthIndicator: MailgunHealthIndicator,
  ) {}

  /* ------------------------------------------------------------------ */
  /*  Liveness — is the process alive?  (no external deps)             */
  /* ------------------------------------------------------------------ */

  checkLiveness() {
    return {
      status: 'ok' as const,
      timestamp: new Date().toISOString(),
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Readiness — can the instance serve traffic?                       */
  /* ------------------------------------------------------------------ */

  async checkReadiness() {
    const [dbStatus, redisStatus, stellarStatus, bullmqStatus, mailgunStatus] =
      await Promise.all([
        this.checkDatabase(),
        this.redisHealthIndicator.isHealthy(),
        this.stellarHealthIndicator.isHealthy(),
        this.bullmqHealthIndicator.isHealthy(),
        this.checkMailgun(),
      ]);

    // A dependency that is "not_configured" does NOT block readiness —
    // only "down" does.
    //
    // Critical dependencies (DB, Redis, BullMQ) gate readiness: if any of
    // them is down the instance cannot serve traffic and must be pulled
    // out of rotation. Degraded dependencies (Stellar, Mailgun) are
    // third-party services whose outage should not mark every pod
    // unready simultaneously; they are reported in details but do not
    // fail readiness.
    const criticalReady =
      dbStatus === 'ok' &&
      redisStatus.status !== 'down' &&
      bullmqStatus.status !== 'down';

    const degraded =
      stellarStatus.status === 'down' ||
      mailgunStatus === 'down' ||
      redisStatus.status === 'down';

    const body = {
      status: criticalReady ? ('ok' as const) : ('error' as const),
      degraded,
      details: {
        database: dbStatus,
        redis: redisStatus.status,
        stellar: stellarStatus.status,
        bullmq: bullmqStatus.status,
        mailgun: mailgunStatus,
      },
    };

    if (!criticalReady) {
      throw new ServiceUnavailableException(body);
    }

    return body;
  }

  /* ------------------------------------------------------------------ */
  /*  Overall health (legacy endpoint — same semantics as readiness)     */
  /* ------------------------------------------------------------------ */

  async checkHealth() {
    return this.checkReadiness();
  }

  /* ------------------------------------------------------------------ */
  /*  Private helpers                                                    */
  /* ------------------------------------------------------------------ */

  private async checkMailgun(): Promise<'up' | 'down'> {
    try {
      const result = await this.mailgunHealthIndicator.isHealthy('mailgun');
      const detail = (result as Record<string, { status?: string }>).mailgun;
      return detail?.status === 'up' ? 'up' : 'down';
    } catch {
      return 'down';
    }
  }

  private async checkDatabase(): Promise<string> {
    const timeoutMs = parseInt(process.env.HEALTH_DB_TIMEOUT_MS ?? '3000', 10);

    let timer: NodeJS.Timeout | undefined;

    try {
      if (!this.dataSource.isInitialized) {
        return 'disconnected';
      }

      await Promise.race([
        this.dataSource.query('SELECT 1'),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(`Database query timed out after ${timeoutMs}ms`),
              ),
            timeoutMs,
          );
        }),
      ]);

      return 'ok';
    } catch (error: any) {
      this.logger.error(`Database health check failed: ${error.message}`);
      return 'error';
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
