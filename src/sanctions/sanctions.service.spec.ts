import { Test, TestingModule } from '@nestjs/testing';
import { SanctionsService } from './sanctions.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { KycScreening, ScreeningStatus } from './entities/kyc-screening.entity';
import { User } from '../users/user.entity';
import { OpenSanctionsProvider } from './providers/open-sanctions.provider';
import { OfacProvider } from './providers/ofac.provider';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuditLogsService } from '../audit-logs/audit-logs.service';

describe('SanctionsService', () => {
  let service: SanctionsService;
  let auditLogs: { createLog: jest.Mock };

  beforeEach(async () => {
    auditLogs = { createLog: jest.fn().mockResolvedValue(undefined) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SanctionsService,
        {
          provide: getRepositoryToken(KycScreening),
          useValue: {
            findOne: jest.fn(),
            create: jest.fn().mockImplementation((v) => ({ id: 'screening1', ...v })),
            save: jest.fn().mockImplementation(async (v) => v),
            createQueryBuilder: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOne: jest.fn(),
          },
        },
        {
          provide: OpenSanctionsProvider,
          useValue: {
            screen: jest.fn(),
          },
        },
        {
          provide: OfacProvider,
          useValue: {
            screen: jest.fn(),
            syncFromTreasury: jest.fn(),
          },
        },
        { provide: AuditLogsService, useValue: auditLogs },
      ],
    }).compile();

    service = module.get<SanctionsService>(SanctionsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('screenUser', () => {
    it('should fail-closed (return ERROR) if a provider fails', async () => {
      (service as any).userRepo.findOne.mockResolvedValue({ firstName: 'Test', lastName: 'User' });
      (service as any).openSanctions.screen.mockResolvedValue({ matches: [], failed: true });
      (service as any).ofac.screen.mockResolvedValue({ matches: [], failed: false });

      const screening = await service.screenUser('user1');
      expect(screening.status).toBe(ScreeningStatus.ERROR);
    });

    it('should flag a known-sanctioned test fixture', async () => {
      (service as any).userRepo.findOne.mockResolvedValue({ firstName: 'Test', lastName: 'User' });
      (service as any).openSanctions.screen.mockResolvedValue({ matches: [{ score: 99 }], failed: false });
      const screening = await service.screenUser('user1');
      expect(screening.status).toBe(ScreeningStatus.BLOCKED);
    });

    it('should clear a clean test fixture', async () => {
      (service as any).userRepo.findOne.mockResolvedValue({ firstName: 'Test', lastName: 'User' });
      (service as any).openSanctions.screen.mockResolvedValue({ matches: [], failed: false });
      (service as any).ofac.screen.mockResolvedValue({ matches: [], failed: false });
      const screening = await service.screenUser('user1');
      expect(screening.status).toBe(ScreeningStatus.CLEAR);
    });

    it('creates an audit log row for manual/automated screens', async () => {
      (service as any).userRepo.findOne.mockResolvedValue({ firstName: 'Test', lastName: 'User' });
      (service as any).openSanctions.screen.mockResolvedValue({ matches: [], failed: false });
      (service as any).ofac.screen.mockResolvedValue({ matches: [], failed: false });

      await service.screenUser('user1');
      expect(auditLogs.createLog).toHaveBeenCalledWith(expect.objectContaining({
        metadata: expect.objectContaining({ event: 'sanctions.screen', userId: 'user1' }),
      }));
    });
  });

  describe('overrideScreening', () => {
    it('should record who overrode a flagged match and why', async () => {
      const screening = { id: 'screening1', userId: 'u1', status: ScreeningStatus.BLOCKED };
      (service as any).screeningRepo.findOne.mockResolvedValue(screening);
      await service.overrideScreening('screening1', 'admin1', 'False positive');
      expect((service as any).screeningRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          overriddenBy: 'admin1',
          overrideReason: 'False positive',
        }),
      );
      expect(auditLogs.createLog).toHaveBeenCalledWith(expect.objectContaining({
        actorId: 'admin1',
        metadata: expect.objectContaining({ event: 'sanctions.override', screeningId: 'screening1', previousStatus: ScreeningStatus.BLOCKED }),
      }));
    });

    it('rejects overriding an ERROR screening', async () => {
      const screening = { id: 'screening1', userId: 'u1', status: ScreeningStatus.ERROR };
      (service as any).screeningRepo.findOne.mockResolvedValue(screening);
      await expect(
        service.overrideScreening('screening1', 'admin1', 'reason'),
      ).rejects.toThrow(BadRequestException);
      expect((service as any).screeningRepo.save).not.toHaveBeenCalled();
      expect(auditLogs.createLog).not.toHaveBeenCalled();
    });

    it('should throw an error if the screening is not found', async () => {
      (service as any).screeningRepo.findOne.mockResolvedValue(null);
      await expect(
        service.overrideScreening('screening1', 'admin1', 'reason'),
      ).rejects.toThrow(new NotFoundException('Screening screening1 not found'));
    });

    it('should throw an error if the screening is already clear', async () => {
      const screening = { id: 'screening1', status: ScreeningStatus.CLEAR };
      (service as any).screeningRepo.findOne.mockResolvedValue(screening);
      await expect(
        service.overrideScreening('screening1', 'admin1', 'reason'),
      ).rejects.toThrow(new ForbiddenException('Screening is already CLEAR'));
    });
  });
});
