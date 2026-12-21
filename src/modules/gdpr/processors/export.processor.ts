import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as archiver from 'archiver';
import { ConfigService } from '@nestjs/config';
import { instanceToPlain } from 'class-transformer';
import { PassThrough } from 'stream';
import Mailgun from 'mailgun.js';
import * as FormData from 'form-data';
import { escapeCsvField, toCsvRow } from '../../../common/utils/csv.util';

import { User } from '../../../users/user.entity';
import { Wallet } from '../../../wallets/entities/wallet.entity';
import { Transaction } from '../../../transactions/entities/transaction.entity';
import { LedgerEntry } from '../../../ledger/entities/ledger-entry.entity';
import { Notification } from '../../../notifications/entities/notification.entity';
import { KYCApplication } from '../../../kyc/entities/kyc-application.entity';
import { AuditLog } from '../../../audit-logs/entities/audit-log.entity';
import { Referral } from '../../../referrals/entities/referral.entity';
import { RateAlert } from '../../../rate-alerts/entities/rate-alert.entity';
import {
  STORAGE_SERVICE_TOKEN,
  StorageService,
} from '../../storage/storage.service';

/** Export links (and the archives behind them) live for 48 hours. */
export const EXPORT_TTL_SECONDS = 48 * 3600;

@Processor('gdpr-export')
export class ExportProcessor extends WorkerHost {
  private readonly logger = new Logger(ExportProcessor.name);

  constructor(
    @Inject(STORAGE_SERVICE_TOKEN)
    private readonly storageService: StorageService,
    @InjectQueue('gdpr-export') private readonly exportQueue: Queue,
    private readonly configService: ConfigService,
    @InjectRepository(User) private userRepository: Repository<User>,
    @InjectRepository(Wallet) private walletRepository: Repository<Wallet>,
    @InjectRepository(Transaction)
    private transactionRepository: Repository<Transaction>,
    @InjectRepository(LedgerEntry)
    private ledgerRepository: Repository<LedgerEntry>,
    @InjectRepository(Notification)
    private notificationRepository: Repository<Notification>,
    @InjectRepository(KYCApplication)
    private kycApplicationRepository: Repository<KYCApplication>,
    @InjectRepository(AuditLog)
    private auditLogRepository: Repository<AuditLog>,
    @InjectRepository(Referral)
    private referralRepository: Repository<Referral>,
    @InjectRepository(RateAlert)
    private rateAlertRepository: Repository<RateAlert>,
  ) {
    super();
  }

  async process(job: Job<any>): Promise<void> {
    // Scheduled cleanup: archives are removed once their link has expired.
    if (job.name === 'cleanup') {
      await this.storageService.delete(job.data.key);
      return;
    }

    const { userId, email } = job.data as { userId: string; email: string };
    this.logger.log(`Processing GDPR export for user ${userId}`);

    try {
      // Fail the job up front rather than reporting success with no email.
      if (
        !this.configService.get<string>('MAILGUN_API_KEY') ||
        !this.configService.get<string>('MAILGUN_DOMAIN')
      ) {
        throw new Error('Mailgun is not configured; cannot deliver export');
      }

      const data = await this.collectData(userId);
      const buffer = await this.streamToBuffer(this.createZipStream(data));

      // Goes through StorageService so STORAGE_DRIVER=local works too.
      const key = await this.storageService.upload(
        {
          buffer,
          size: buffer.length,
          mimetype: 'application/zip',
          originalname: 'export.zip',
        } as Express.Multer.File,
        'exports',
      );

      await this.exportQueue.add(
        'cleanup',
        { key },
        { delay: EXPORT_TTL_SECONDS * 1000, removeOnComplete: true },
      );

      const signedUrl = await this.storageService.getSignedUrl(
        key,
        EXPORT_TTL_SECONDS,
      );

      await this.sendEmail(email, signedUrl);
      this.logger.log(`Export completed for user ${userId}`);
    } catch (error) {
      this.logger.error(`Export failed for user ${userId}`, error);
      throw error;
    }
  }

  private async collectData(userId: string) {
    const [user, wallets, transactions] = await Promise.all([
      this.userRepository.findOne({ where: { id: userId } }),
      this.walletRepository.find({ where: { userId } }),
      this.transactionRepository.find({ where: { userId } }),
    ]);

    const transactionIds = transactions.map((t) => t.id);
    const ledgerEntries =
      transactionIds.length > 0
        ? await this.ledgerRepository.find({
            where: {
              transactionId: (await import('typeorm')).In(transactionIds),
            },
          })
        : [];

    const [notifications, kycApplicationRows, auditLogs, referrals, rateAlerts] =
      await Promise.all([
        this.notificationRepository.find({ where: { userId } }),
        this.kycApplicationRepository.find({ where: { userId } }),
        // AuditLog has no userId column; the owner is actorId.
        this.auditLogRepository.find({ where: { actorId: userId } }),
        this.referralRepository.find({
          where: [{ referrerId: userId }, { refereeId: userId }],
        }),
        this.rateAlertRepository.find({ where: { userId } }),
      ]);

    // The application rows are exported, the storage keys inside them are not.
    const kycApplications = kycApplicationRows.map((application) => ({
      ...application,
      documents: Object.fromEntries(
        Object.entries(application.documents ?? {}).map(([type, document]) => [
          type,
          { mimeType: document?.mimeType ?? null },
        ]),
      ),
    }));

    // Explicit allow-list: never export secrets or internal risk/scoring fields.
    const safeProfile = user
      ? {
          id: user.id,
          email: user.email,
          firstName: user.firstName ?? null,
          lastName: user.lastName ?? null,
          username: (user as any).username ?? null,
          phone: (user as any).phone ?? null,
          stellarPublicKey: (user as any).stellarPublicKey ?? null,
          kycStatus: (user as any).kycStatus ?? null,
          preferredCurrency: (user as any).preferredCurrency ?? null,
          preferredLocale: (user as any).preferredLocale ?? null,
          createdAt: (user as any).createdAt ?? null,
          updatedAt: (user as any).updatedAt ?? null,
        }
      : null;

    // Export only user-facing audit log fields; exclude sensitive metadata.
    const safeAuditLogs = auditLogs.map((log: any) => ({
      id: log.id,
      action: log.action,
      severity: log.severity ?? null,
      status: log.status ?? null,
      entity: log.entity ?? null,
      entityId: log.entityId ?? null,
      actorType: log.actorType ?? null,
      targetUserId: log.targetUserId ?? null,
      createdAt: log.createdAt ?? null,
    }));

    return {
      profile: safeProfile ? [safeProfile] : [],
      wallets: wallets.map((wallet) => instanceToPlain(wallet)),
      transactions: transactions.map((tx) => instanceToPlain(tx)),
      ledgerEntries: ledgerEntries.map((entry) => instanceToPlain(entry)),
      notifications: notifications.map((n) => instanceToPlain(n)),
      kycApplications,
      auditLogs: safeAuditLogs,
      referrals: referrals.map((r) => instanceToPlain(r)),
      rateAlerts: rateAlerts.map((a) => instanceToPlain(a)),
    };
  }

  private createZipStream(data: any): PassThrough {
    const archive = archiver('zip', { zlib: { level: 9 } });
    const passThrough = new PassThrough();

    archive.pipe(passThrough);

    for (const [key, records] of Object.entries(data)) {
      const recordsArray = records as any[];
      if (recordsArray && recordsArray.length > 0) {
        archive.append(JSON.stringify(recordsArray, null, 2), {
          name: `${key}.json`,
        });
        archive.append(this.convertToCSV(recordsArray), { name: `${key}.csv` });
      }
    }

    archive.finalize();
    return passThrough;
  }

  private async streamToBuffer(stream: PassThrough): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  private convertToCSV(data: any[]): string {
    if (!data || data.length === 0) return '';
    const headers = Object.keys(data[0]).filter((key) => {
      const val = data[0][key];
      return val !== null && typeof val !== 'object';
    });
    const rows = data.map((item) =>
      toCsvRow(headers.map((header) => item[header] ?? '')),
    );
    return [toCsvRow(headers), ...rows].join('\n');
  }

  private async sendEmail(to: string, link: string) {
    const apiKey = this.configService.get<string>('MAILGUN_API_KEY');
    const domain = this.configService.get<string>('MAILGUN_DOMAIN');
    const fromEmail =
      this.configService.get<string>('MAILGUN_FROM_EMAIL') ||
      'no-reply@nexafx.com';

    if (!apiKey || !domain) {
      throw new Error('Mailgun config missing, cannot send export email');
    }

    const mailgun = new Mailgun(FormData);
    const client = mailgun.client({ username: 'api', key: apiKey });

    await client.messages.create(domain, {
      from: `NexaFX GDPR <${fromEmail}>`,
      to: [to],
      subject: 'Your Data Export is Ready',
      text: `Your data export has been completed successfully.\n\nYou can download it here: ${link}\n\nThis link will expire in 48 hours.`,
    });
  }
}
