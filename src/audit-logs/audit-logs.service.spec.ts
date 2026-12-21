import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AuditLogsService } from './audit-logs.service';
import { AuditLogsRepository } from './audit-logs.repository';
import { AuditLogExportJobRepository } from './repositories/audit-log-export-job.repository';
import { AuditLogScheduleRepository } from './repositories/audit-log-schedule.repository';
import { AuditEntityType } from './enums/audit-entity-type.enum';
import { STORAGE_SERVICE_TOKEN } from '../modules/storage/storage.service';
import { ExportJobStatus } from './entities/audit-log-export-job.entity';

describe('AuditLogsService', () => {
  let service: AuditLogsService;
  let repository: AuditLogsRepository;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditLogsService,
        {
          provide: AuditLogsRepository,
          useValue: {
            createAuditLog: jest.fn(),
            findLogsWithPagination: jest.fn(),
          },
        },
        {
          provide: AuditLogExportJobRepository,
          useValue: {
            createJob: jest.fn(),
            updateJobStatus: jest.fn(),
            getJob: jest.fn(),
          },
        },
        {
          provide: AuditLogScheduleRepository,
          useValue: {
            createSchedule: jest.fn(),
            getDueSchedules: jest.fn(),
            updateLastRun: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(),
          },
        },
        {
          provide: STORAGE_SERVICE_TOKEN,
          useValue: {
            upload: jest.fn().mockResolvedValue('audit-exports/test.csv'),
            download: jest.fn().mockResolvedValue(Buffer.from('stored')),
            getSignedUrl: jest.fn(),
            delete: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<AuditLogsService>(AuditLogsService);
    repository = module.get<AuditLogsRepository>(AuditLogsRepository);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createLog', () => {
    it('should create an audit log', async () => {
      const createDto = {
        userId: 'user-123',
        action: 'TEST_ACTION',
        entity: AuditEntityType.SYSTEM,
        ipAddress: '127.0.0.1',
      };

      const mockLog = { id: 'log-123', ...createDto };
      jest
        .spyOn(repository, 'createAuditLog')
        .mockResolvedValue(mockLog as any);

      await service.createLog(createDto);

      expect(repository.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining(createDto),
      );
    });
  });
});


  describe('exportAuditLogs', () => {
    it('pages through all rows (no 99999 truncation)', async () => {
      const exportJobRepo = (service as any).exportJobRepository;
      exportJobRepo.createJob.mockResolvedValue({ id: 'job1' });
      exportJobRepo.updateJobStatus.mockResolvedValue({ id: 'job1', status: ExportJobStatus.COMPLETED });

      const page1 = { logs: Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}`, action: 'A', createdAt: new Date() })), pagination: { total: 100001, page: 1, limit: 1000, totalPages: 101 } };
      const page2 = { logs: Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}`, action: 'A', createdAt: new Date() })), pagination: { total: 100001, page: 2, limit: 1000, totalPages: 101 } };
      const last = { logs: [{ id: 'z', action: 'A', createdAt: new Date() }], pagination: { total: 100001, page: 101, limit: 1000, totalPages: 101 } };
      (repository.findLogsWithPagination as jest.Mock)
        .mockResolvedValueOnce(page1)
        .mockResolvedValueOnce(page2)
        .mockResolvedValueOnce(last);

      await service.exportAuditLogs('admin1', { startDate: '2026-01-01', endDate: '2026-01-31' }, 'CSV' as any);

      // called multiple times (paged), never with limit 99999
      const calls = (repository.findLogsWithPagination as jest.Mock).mock.calls;
      expect(calls.length).toBeGreaterThan(1);
      for (const call of calls) {
        expect(call[0].limit).not.toBe(99999);
      }
    });
  });

  describe('downloadExportJob', () => {
    it('serves the stored file (byte-identical) instead of regenerating', async () => {
      const exportJobRepo = (service as any).exportJobRepository;
      const storage = (service as any).storageService;
      exportJobRepo.getJob.mockResolvedValue({ id: 'job1', adminUserId: 'admin1', status: ExportJobStatus.COMPLETED, storageKey: 'k1', filename: 'audit.csv', filters: {} });
      storage.download.mockResolvedValue(Buffer.from('stored-bytes'));

      const out = await service.downloadExportJob('admin1', 'job1');
      expect(out.buffer.toString()).toBe('stored-bytes');
      expect(storage.download).toHaveBeenCalledWith('k1');
      expect(repository.findLogsWithPagination).not.toHaveBeenCalled();
    });
  });
