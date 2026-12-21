import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'crypto';
import PDFDocument from 'pdfkit';
import { format } from 'date-fns';
import { AuditLogsRepository } from './audit-logs.repository';
import { AuditLogExportJobRepository } from './repositories/audit-log-export-job.repository';
import { AuditLogScheduleRepository } from './repositories/audit-log-schedule.repository';
import { CreateAuditLogDto } from './dto/create-audit-log.dto';
import { GetAuditLogsDto } from './dto/get-audit-logs.dto';
import { AuditEntityType } from './enums/audit-entity-type.enum';
import {
  AuditLogExportJob,
  ExportJobStatus,
  ExportFormat,
} from './entities/audit-log-export-job.entity';
import {
  AuditLogSchedule,
  ScheduleFrequency,
} from './entities/audit-log-schedule.entity';
import { AuditLog } from './entities/audit-log.entity';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import Mailgun from 'mailgun.js';
import * as FormData from 'form-data';
import { STORAGE_SERVICE_TOKEN, StorageService } from '../modules/storage/storage.service';
import { toCsvRow } from '../common/utils/csv.util';

@Injectable()
export class AuditLogsService {
  private readonly logger = new Logger(AuditLogsService.name);
  private readonly TEMP_FILES_DIR = '/tmp/audit-exports';

  constructor(
    private readonly auditLogsRepository: AuditLogsRepository,
    private readonly exportJobRepository: AuditLogExportJobRepository,
    private readonly scheduleRepository: AuditLogScheduleRepository,
    private readonly configService: ConfigService,
    @Inject(STORAGE_SERVICE_TOKEN)
    private readonly storageService: StorageService,
  ) {}

  async createLog(createAuditLogDto: CreateAuditLogDto): Promise<void> {
    try {
      const actorId = createAuditLogDto.actorId || createAuditLogDto.userId;
      const resourceType =
        createAuditLogDto.resourceType || createAuditLogDto.entity;
      const resourceId =
        createAuditLogDto.resourceId || createAuditLogDto.entityId;

      await this.auditLogsRepository.createAuditLog({
        ...createAuditLogDto,
        actorId,
        resourceType,
        resourceId,
        status: createAuditLogDto.status || 'SUCCESS',
      });
    } catch (error: any) {
      this.logger.error(
        `Failed to create audit log: ${error.message}`,
        error.stack,
      );
      // Don't throw error to prevent breaking main functionality
    }
  }

  async log(
    actorId: string | null,
    action: string,
    resourceType: string,
    resourceId: string | null,
    status: 'SUCCESS' | 'FAILURE',
    metadata?: Record<string, any>,
    request?: any,
  ): Promise<void> {
    try {
      const ipAddress = request ? this.getClientIp(request) : null;
      const userAgent = request ? request.headers?.['user-agent'] : null;

      let impersonatedByAdminId = null;
      if (request?.user?.isImpersonation && request?.user?.impersonatedBy) {
        impersonatedByAdminId = request.user.impersonatedBy;
      }

      await this.auditLogsRepository.createAuditLog({
        actorId,
        action,
        resourceType,
        resourceId,
        status: status as any,
        metadata,
        ipAddress,
        userAgent,
        impersonatedByAdminId,
      } as any);
    } catch (error: any) {
      this.logger.error(
        `[CRITICAL] Failed to write audit log: ${error.message}`,
        error.stack,
      );
      // Don't throw error to prevent breaking main functionality
    }
  }

  async getLogs(filters: GetAuditLogsDto) {
    return this.auditLogsRepository.findLogsWithPagination(filters);
  }

  async getPrivilegedLogs(filters: GetAuditLogsDto) {
    return this.auditLogsRepository.findLogsWithPagination(filters, {
      includeSensitive: true,
    });
  }

  async getLogsByUserId(userId: string, filters?: Partial<GetAuditLogsDto>) {
    const completeFilters: GetAuditLogsDto = {
      ...filters,
      userId,
    };
    return this.getLogs(completeFilters);
  }

  /**
   * Helper to extract IP from request object
   * Can be used by controllers/interceptors before calling createLog
   */
  getClientIp(request: any): string {
    if (!request) return '';

    // X-Forwarded-For is honoured only via Express 'trust proxy' (req.ip).
    return request.ip || request.socket?.remoteAddress || '';
  }

  // Helper methods for common log types
  async logAuthEvent(
    userId: string | undefined,
    action: string,
    metadata?: Record<string, any>,
    isSensitive: boolean = false,
  ) {
    return this.createLog({
      userId,
      action,
      entity: AuditEntityType.AUTH,
      metadata,
      isSensitive,
    });
  }

  async logTransactionEvent(
    userId: string | undefined,
    action: string,
    transactionId: string | undefined,
    metadata?: Record<string, any>,
  ) {
    return this.createLog({
      userId,
      action,
      entity: AuditEntityType.TRANSACTION,
      entityId: transactionId,
      metadata,
    });
  }

  async logWalletEvent(
    userId: string | undefined,
    action: string,
    walletId: string,
    metadata?: Record<string, any>,
  ) {
    return this.createLog({
      userId,
      action,
      entity: AuditEntityType.WALLET,
      entityId: walletId,
      metadata,
    });
  }

  async logSystemEvent(
    action: string,
    entityId?: string,
    metadata?: Record<string, any>,
    isSensitive?: boolean,
  ) {
    return this.createLog({
      action,
      entity: AuditEntityType.SYSTEM,
      entityId,
      metadata,
      isSensitive,
    });
  }

  private async fetchAllLogs(filters: {
    startDate?: string;
    endDate?: string;
    userId?: string;
    action?: string;
  }): Promise<AuditLog[]> {
    const pageSize = 1000;
    let page = 1;
    const all: AuditLog[] = [];
    for (;;) {
      const result = await this.auditLogsRepository.findLogsWithPagination(
        { ...filters, page, limit: pageSize } as GetAuditLogsDto,
        { includeSensitive: true },
      );
      all.push(...result.logs);
      if (result.logs.length < pageSize || all.length >= result.pagination.total) {
        break;
      }
      page += 1;
    }
    return all;
  }

  /**
   * Export audit logs - pages through all rows and stores the generated file.
   */
  async exportAuditLogs(
    adminUserId: string,
    filters: {
      startDate?: string;
      endDate?: string;
      userId?: string;
      action?: string;
    },
    format: 'PDF' | 'CSV',
  ): Promise<{ jobId: string; data?: Buffer; isAsync: boolean }> {
    const job = await this.exportJobRepository.createJob(
      adminUserId,
      format as ExportFormat,
      filters,
    );

    try {
      await this.exportJobRepository.updateJobStatus(job.id, ExportJobStatus.PROCESSING);

      const logs = await this.fetchAllLogs(filters);
      const isAsync = logs.length > 5000;

      let buffer: Buffer;
      let filename: string;
      if (format === 'PDF') {
        const pdfResult = await this.generatePdfExport(logs, filters);
        buffer = pdfResult.buffer;
        filename = pdfResult.filename;
      } else {
        const csvResult = this.generateCsvExport(logs);
        buffer = csvResult.buffer;
        filename = csvResult.filename;
      }

      const fileHash = createHash('sha256').update(buffer).digest('hex');
      const storageKey = await this.storageService.upload(
        {
          buffer,
          size: buffer.length,
          mimetype: format === 'PDF' ? 'application/pdf' : 'text/csv',
          originalname: filename,
        } as any,
        'audit-exports',
      );

      await this.exportJobRepository.updateJobStatus(job.id, ExportJobStatus.COMPLETED, {
        filename,
        fileSize: buffer.length,
        recordCount: logs.length,
        storageKey,
        fileHash,
      } as any);

      await this.createLog({
        userId: adminUserId,
        action: 'AUDIT_EXPORT',
        entity: AuditEntityType.SYSTEM,
        entityId: job.id,
        metadata: { format, recordCount: logs.length, filters, filename, fileHash },
      });

      return { jobId: job.id, data: isAsync ? undefined : buffer, isAsync };
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(`Export job ${job.id} failed: ${err.message}`, err.stack);
      await this.exportJobRepository.updateJobStatus(job.id, ExportJobStatus.FAILED, { errorMessage: err.message });
      throw err;
    }
  }

  /**
   * Generate PDF export with SHA-256 hash footer for tamper evidence
   */
  private generatePdfExport(
    logs: AuditLog[],
    filters: Record<string, any>,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];
    const now = new Date();
    const filename = `audit-export-${format(now, 'yyyy-MM-dd-HHmmss')}.pdf`;
    const buffer = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    // Title and metadata
    doc
      .fontSize(20)
      .font('Helvetica-Bold')
      .text('Audit Log Export', { align: 'center' })
      .moveDown(0.5);

    const dateRange =
      filters.startDate && filters.endDate
        ? `${filters.startDate} to ${filters.endDate}`
        : filters.startDate
          ? `From ${filters.startDate}`
          : filters.endDate
            ? `Until ${filters.endDate}`
            : 'All dates';

    doc
      .fontSize(10)
      .font('Helvetica')
      .text(`Generated: ${format(now, 'yyyy-MM-dd HH:mm:ss')}`, {
        align: 'center',
      })
      .text(`Date Range: ${dateRange}`, { align: 'center' })
      .text(`Total Records: ${logs.length}`, { align: 'center' })
      .moveDown(1);

    // Table header
    const tableTop = doc.y;
    const col1 = 50,
      col2 = 130,
      col3 = 200,
      col4 = 280,
      col5 = 360,
      col6 = 450;
    const rowHeight = 15;

    doc
      .fontSize(9)
      .font('Helvetica-Bold')
      .text('Timestamp', col1, tableTop)
      .text('User ID', col2, tableTop)
      .text('Action', col3, tableTop)
      .text('Entity', col4, tableTop)
      .text('Entity ID', col5, tableTop)
      .text('IP Address', col6, tableTop);

    doc
      .moveTo(50, tableTop + 12)
      .lineTo(550, tableTop + 12)
      .stroke();

    // Table rows
    let yPos = tableTop + 20;
    const eventIds: string[] = [];

    for (const log of logs) {
      eventIds.push(log.id);

      const timestamp = format(new Date(log.createdAt), 'yyyy-MM-dd HH:mm:ss');
      const userId = log.userId ? log.userId.substring(0, 8) : 'N/A';
      const action = log.action.substring(0, 20);
      const entity = log.entity.substring(0, 12);
      const entityId = log.entityId ? log.entityId.substring(0, 12) : '-';
      const ip = log.ipAddress || '-';

      doc
        .fontSize(8)
        .font('Helvetica')
        .text(timestamp, col1, yPos, { width: 70 })
        .text(userId, col2, yPos, { width: 60 })
        .text(action, col3, yPos, { width: 70 })
        .text(entity, col4, yPos, { width: 70 })
        .text(entityId, col5, yPos, { width: 70 })
        .text(ip, col6, yPos, { width: 60 });

      yPos += rowHeight;

      // Check if we need a new page
      if (yPos > 700) {
        doc.addPage();
        yPos = 50;
      }
    }

    // Footer with SHA-256 hash
    doc
      .moveTo(50, doc.y + 10)
      .lineTo(550, doc.y + 10)
      .stroke();
    doc.moveDown(1);

    const hashInput = eventIds.join(',');
    const hash = crypto.createHash('sha256').update(hashInput).digest('hex');

    doc
      .fontSize(8)
      .font('Helvetica')
      .text(`Tamper Evidence Hash (SHA-256): ${hash}`, {
        align: 'center',
      })
      .text(`© ${new Date().getFullYear()} NexaFx Audit Export`, {
        align: 'center',
      });

    doc.end();

    return buffer.then((content) => ({ buffer: content, filename }));
  }

  /**
   * Generate CSV export
   */
  private generateCsvExport(logs: AuditLog[]): {
    buffer: Buffer;
    filename: string;
  } {
    const now = new Date();
    let csv =
      'Timestamp,User ID,Action,Entity,Entity ID,IP Address,User Agent\n';

    for (const log of logs) {
      csv +=
        toCsvRow([
          format(new Date(log.createdAt), 'yyyy-MM-dd HH:mm:ss'),
          log.userId,
          log.action,
          log.entity,
          log.entityId,
          log.ipAddress,
          log.userAgent,
        ]) + '\n';
    }

    return {
      buffer: Buffer.from(csv, 'utf-8'),
      filename: `audit-export-${format(now, 'yyyy-MM-dd-HHmmss')}.csv`,
    };
  }

  /**
   * Get export job status
   */
  async getExportJobStatus(
    adminUserId: string,
    jobId: string,
  ): Promise<AuditLogExportJob> {
    const job = await this.exportJobRepository.getJob(jobId);
    if (!job) throw new BadRequestException('Export job not found');
    if (job.adminUserId !== adminUserId)
      throw new BadRequestException('Unauthorized');
    return job;
  }

  /**
   * Get export job data for download (serves the stored file).
   */
  async downloadExportJob(
    adminUserId: string,
    jobId: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const job = await this.getExportJobStatus(adminUserId, jobId);
    if (job.status !== ExportJobStatus.COMPLETED)
      throw new BadRequestException('Export job not ready');
    if (!job.storageKey) {
      throw new BadRequestException('Export file is not available');
    }

    const buffer = await this.storageService.download(job.storageKey);
    return { buffer, filename: job.filename || `audit-export-${job.id}` };
  }

  /**
   * Schedule monthly audit log delivery
   */
  async scheduleMonthlyDelivery(
    adminUserId: string,
    adminEmail: string,
  ): Promise<AuditLogSchedule> {
    // Calculate next run (1st of next month)
    const now = new Date();
    let nextRun = new Date(now.getFullYear(), now.getMonth() + 1, 1);

    // If we're before the 1st, set to 1st of this month
    if (now.getDate() === 1) {
      nextRun = new Date(now.getFullYear(), now.getMonth(), 1);
    }

    const schedule = await this.scheduleRepository.createSchedule(
      adminUserId,
      adminEmail,
      ScheduleFrequency.MONTHLY,
      nextRun,
    );

    // Log the scheduling action
    await this.createLog({
      userId: adminUserId,
      action: 'AUDIT_SCHEDULE_CREATED',
      entity: AuditEntityType.SYSTEM,
      entityId: schedule.id,
      metadata: {
        frequency: ScheduleFrequency.MONTHLY,
        adminEmail,
        nextRun,
      },
    });

    return schedule;
  }

  /**
   * Process scheduled monthly deliveries (called by cron)
   */
  async processScheduledExports(): Promise<{
    processed: number;
    failed: number;
  }> {
    const schedules = await this.scheduleRepository.getDueSchedules();
    let processed = 0;
    let failed = 0;

    const now = new Date();

    for (const schedule of schedules) {
      if (schedule.nextRun <= now && schedule.isActive) {
        try {
          // Generate export for previous month
          const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
          const monthEnd = new Date(now.getFullYear(), now.getMonth(), 0);

          const filters = {
            startDate: format(prevMonth, 'yyyy-MM-dd'),
            endDate: format(monthEnd, 'yyyy-MM-dd'),
          };

          const exportJob = await this.exportAuditLogs(
            schedule.adminUserId,
            filters,
            'PDF',
          );

          const downloadResult = await this.downloadExportJob(
            schedule.adminUserId,
            exportJob.jobId,
          );

          const apiKey = this.configService.get<string>('MAILGUN_API_KEY');
          const domain = this.configService.get<string>('MAILGUN_DOMAIN');
          const fromEmail =
            this.configService.get<string>('MAILGUN_FROM_EMAIL') ||
            'no-reply@nexafx.com';
          if (!apiKey || !domain) {
            throw new Error('Mail service is not configured; cannot deliver scheduled audit export');
          }

          const mailgun = new Mailgun(FormData as any);
          const client = mailgun.client({ username: 'api', key: apiKey });
          await client.messages.create(domain, {
            from: `NexaFX Audit <${fromEmail}>`,
            to: [schedule.adminEmail],
            subject: `Monthly audit export (${filters.startDate} to ${filters.endDate})`,
            text: `Attached is the scheduled monthly audit export for ${filters.startDate} to ${filters.endDate}.`,
            attachment: [{ filename: downloadResult.filename, data: downloadResult.buffer }],
          } as any);

          this.logger.log(`Sent monthly audit export to ${schedule.adminEmail}`);

          // Update schedule for next month
          const nextRun = new Date(now.getFullYear(), now.getMonth() + 1, 1);
          await this.scheduleRepository.updateLastRun(schedule.id, nextRun);

          processed += 1;
        } catch (error: unknown) {
          const err = error instanceof Error ? error : new Error(String(error));
          this.logger.error(
            `Failed to process schedule ${schedule.id}: ${err.message}`,
          );
          failed += 1;
        }
      }
    }

    return { processed, failed };
  }
}
