import { Repository } from 'typeorm';
import { User, UserKycTier } from '../users/user.entity';
import { Transaction } from '../transactions/entities/transaction.entity';
import { LoanApplication } from './entities/loan-application.entity';
import { ComplianceFlag } from '../modules/compliance/entities/compliance-flag.entity';
import { CreditScoringService } from './credit-scoring.service';

describe('CreditScoringService', () => {
  let service: CreditScoringService;
  let userRepo: jest.Mocked<Pick<Repository<User>, 'findOneOrFail'>>;
  let transactionRepo: jest.Mocked<Pick<Repository<Transaction>, 'count'>>;
  let loanRepo: jest.Mocked<Pick<Repository<LoanApplication>, 'count'>>;
  let complianceFlagRepo: jest.Mocked<
    Pick<Repository<ComplianceFlag>, 'count'>
  >;

  beforeEach(() => {
    userRepo = { findOneOrFail: jest.fn() };
    transactionRepo = { count: jest.fn() };
    loanRepo = { count: jest.fn() };
    complianceFlagRepo = { count: jest.fn() };
    service = new CreditScoringService(
      userRepo as unknown as Repository<User>,
      transactionRepo as unknown as Repository<Transaction>,
      loanRepo as unknown as Repository<LoanApplication>,
      complianceFlagRepo as unknown as Repository<ComplianceFlag>,
    );
  });

  it('adds positive factors and penalizes defaults and recent open flags', async () => {
    userRepo.findOneOrFail.mockResolvedValue({
      kycTier: UserKycTier.ENHANCED,
      createdAt: new Date(Date.now() - 200 * 86_400_000),
    } as User);
    transactionRepo.count.mockResolvedValue(21);
    complianceFlagRepo.count.mockResolvedValue(2);
    loanRepo.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    await expect(service.score('user-1')).resolves.toBe(30);
    expect(transactionRepo.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-1' }),
      }),
    );
    expect(complianceFlagRepo.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-1' }),
      }),
    );
  });

  it('clamps a score below zero to zero', async () => {
    userRepo.findOneOrFail.mockResolvedValue({
      kycTier: UserKycTier.NONE,
      createdAt: new Date(),
    } as User);
    transactionRepo.count.mockResolvedValue(0);
    complianceFlagRepo.count.mockResolvedValue(20);
    loanRepo.count.mockResolvedValue(0);

    await expect(service.score('user-1')).resolves.toBe(0);
  });
});
