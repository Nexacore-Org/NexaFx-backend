import { Test, TestingModule } from '@nestjs/testing';
import { SanctionsController } from './sanctions.controller';
import { SanctionsService } from './sanctions.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { ScreeningStatus } from './entities/kyc-screening.entity';

describe('SanctionsController', () => {
  let controller: SanctionsController;
  let service: SanctionsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SanctionsController],
      providers: [
        {
          provide: SanctionsService,
          useValue: {
            getLatestScreening: jest.fn(),
            listScreenings: jest.fn(),
            overrideScreening: jest.fn(),
            screenUser: jest.fn(),
            syncOfacList: jest.fn(),
          },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<SanctionsController>(SanctionsController);
    service = module.get<SanctionsService>(SanctionsService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('getMyScreening', () => {
    it('returns only minimal status for the current user (no matches/score/override)', async () => {
      (service.getLatestScreening as jest.Mock).mockResolvedValue({
        status: ScreeningStatus.WARNING,
        matches: [{ name: 'x' }],
        score: 99,
        overriddenBy: 'admin',
        overrideReason: 'secret',
      });

      const result = await controller.getMyScreening({ userId: 'user1' } as any);

      expect(service.getLatestScreening).toHaveBeenCalledWith('user1');
      expect(result).toEqual({ status: 'UNDER_REVIEW' });
      expect(result).not.toHaveProperty('matches');
      expect(result).not.toHaveProperty('score');
      expect(result).not.toHaveProperty('overrideReason');
    });

    it('maps CLEAR to VERIFIED', async () => {
      (service.getLatestScreening as jest.Mock).mockResolvedValue({ status: ScreeningStatus.CLEAR });
      await expect(controller.getMyScreening({ userId: 'user1' } as any)).resolves.toEqual({ status: 'VERIFIED' });
    });
  });

  describe('listScreenings', () => {
    it('passes validated query DTO values to service', async () => {
      await controller.listScreenings({ status: ScreeningStatus.BLOCKED, page: 2, limit: 50 } as any);
      expect(service.listScreenings).toHaveBeenCalledWith(ScreeningStatus.BLOCKED, 2, 50);
    });
  });

  describe('overrideScreening', () => {
    it('calls sanctionsService.overrideScreening with the correct parameters', async () => {
      const dto = { reason: 'test reason' };
      await controller.overrideScreening('screening1', dto as any, { userId: 'admin1' } as any);
      expect(service.overrideScreening).toHaveBeenCalledWith('screening1', 'admin1', 'test reason');
    });
  });

  describe('screenUser', () => {
    it('calls sanctionsService.screenUser with the correct userId', async () => {
      await controller.screenUser('user1');
      expect(service.screenUser).toHaveBeenCalledWith('user1');
    });
  });

  describe('syncOfac', () => {
    it('calls sanctionsService.syncOfacList', async () => {
      await controller.syncOfac();
      expect(service.syncOfacList).toHaveBeenCalled();
    });
  });
});
