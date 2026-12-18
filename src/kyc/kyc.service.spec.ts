jest.mock('../webhooks/services/webhook.service', () => ({
  WebhookService: class WebhookService {},
}));

import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { KycService } from './kyc.service';
import { KycStatus } from './entities/kyc-application.entity';
import { UserKycTier } from '../users/user.entity';

describe('KycService', () => {
  let service: KycService;
  let userRepo: { findOne: jest.Mock };
  let kycRepo: { findOne: jest.Mock };
  let manager: { findOne: jest.Mock };

  const file = { buffer: Buffer.from('x') } as Express.Multer.File;

  beforeEach(() => {
    userRepo = { findOne: jest.fn() };
    kycRepo = { findOne: jest.fn().mockResolvedValue(null) };
    manager = { findOne: jest.fn() };
    const dataSource = {
      transaction: jest.fn((cb: any) => cb(manager)),
    };

    service = new KycService(
      kycRepo as any,
      userRepo as any,
      dataSource as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  describe('applyForKyc – tier prerequisites', () => {
    it('throws when the user does not exist', async () => {
      userRepo.findOne.mockResolvedValue(null);
      await expect(
        service.applyForKyc('u1', UserKycTier.STANDARD, {} as any),
      ).rejects.toThrow(NotFoundException);
    });

    it('requires BASIC before any application', async () => {
      userRepo.findOne.mockResolvedValue({ kycTier: UserKycTier.NONE });
      await expect(
        service.applyForKyc('u1', UserKycTier.STANDARD, {} as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('requires STANDARD before ENHANCED', async () => {
      userRepo.findOne.mockResolvedValue({ kycTier: UserKycTier.BASIC });
      await expect(
        service.applyForKyc('u1', UserKycTier.ENHANCED, {} as any),
      ).rejects.toThrow('ENHANCED tier requires STANDARD tier first');
    });

    it('rejects a second submission while one is pending', async () => {
      userRepo.findOne.mockResolvedValue({ kycTier: UserKycTier.BASIC });
      kycRepo.findOne.mockResolvedValue({ status: KycStatus.PENDING });
      await expect(
        service.applyForKyc('u1', UserKycTier.STANDARD, {} as any),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('applyForKyc – required files', () => {
    beforeEach(() => {
      userRepo.findOne.mockResolvedValue({ kycTier: UserKycTier.BASIC });
    });

    it('requires the government ID front for STANDARD', async () => {
      await expect(
        service.applyForKyc('u1', UserKycTier.STANDARD, { selfie: file }),
      ).rejects.toThrow('Government ID front is required');
    });

    it('requires a selfie for STANDARD', async () => {
      await expect(
        service.applyForKyc('u1', UserKycTier.STANDARD, {
          governmentIdFront: file,
        }),
      ).rejects.toThrow('Selfie is required');
    });
  });

  describe('rejectKyc', () => {
    it('throws when the application does not exist', async () => {
      manager.findOne.mockResolvedValue(null);
      await expect(service.rejectKyc('k1', 'admin', 'bad')).rejects.toThrow(
        'KYC application not found',
      );
    });

    it('throws when the application was already reviewed', async () => {
      manager.findOne.mockResolvedValue({ status: KycStatus.APPROVED });
      await expect(service.rejectKyc('k1', 'admin', 'bad')).rejects.toThrow(
        'KYC already reviewed',
      );
    });
  });
});
