import { BadRequestException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { ComplianceFlag } from '../modules/compliance/entities/compliance-flag.entity';
import { Transaction } from '../transactions/entities/transaction.entity';
import { User } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import {
  LoanApplication,
  LoanStatus,
} from './entities/loan-application.entity';
import {
  LoanRepayment,
  RepaymentStatus,
} from './entities/loan-repayment.entity';
import { CreditScoringService } from './credit-scoring.service';
import { LoansService } from './loans.service';

describe('LoansService', () => {
  let service: LoansService;
  let loanRepo: jest.Mocked<
    Pick<Repository<LoanApplication>, 'findOne' | 'save'>
  >;
  let repaymentRepo: jest.Mocked<
    Pick<Repository<LoanRepayment>, 'find' | 'save' | 'createQueryBuilder'>
  >;
  let complianceFlagRepo: jest.Mocked<
    Pick<Repository<ComplianceFlag>, 'create' | 'save'>
  >;
  let usersService: jest.Mocked<Pick<UsersService, 'findById'>>;
  let queryRunner: {
    connect: jest.Mock;
    startTransaction: jest.Mock;
    commitTransaction: jest.Mock;
    rollbackTransaction: jest.Mock;
    release: jest.Mock;
    manager: {
      find: jest.Mock;
      findOne: jest.Mock;
      create: jest.Mock;
      save: jest.Mock;
      update: jest.Mock;
    };
  };

  beforeEach(() => {
    loanRepo = {
      findOne: jest.fn(),
      save: jest.fn(),
    };
    repaymentRepo = {
      find: jest.fn(),
      save: jest.fn(),
      createQueryBuilder: jest.fn(),
    };
    complianceFlagRepo = {
      create: jest.fn((value) => value as ComplianceFlag),
      save: jest.fn(async (value) => value as ComplianceFlag),
    };
    usersService = { findById: jest.fn() };
    queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager: {
        find: jest.fn(),
        findOne: jest.fn(),
        create: jest.fn((_entity, value) => value),
        save: jest.fn(async (_entity, value) => value),
        update: jest.fn(),
      },
    };
    const dataSource = {
      createQueryRunner: jest.fn(() => queryRunner),
    } as unknown as DataSource;
    service = new LoansService(
      loanRepo as unknown as Repository<LoanApplication>,
      repaymentRepo as unknown as Repository<LoanRepayment>,
      complianceFlagRepo as unknown as Repository<ComplianceFlag>,
      {} as unknown as Repository<Transaction>,
      {} as CreditScoringService,
      usersService as unknown as UsersService,
      dataSource,
    );
  });

  it('allocates a manual repayment to the earliest due instalments first', async () => {
    const first = {
      id: 'repayment-1',
      dueDate: '2026-01-01',
      totalDue: '60.00000000',
      paidAmount: '0.00000000',
      status: RepaymentStatus.SCHEDULED,
    } as LoanRepayment;
    const second = {
      id: 'repayment-2',
      dueDate: '2026-02-01',
      totalDue: '50.00000000',
      paidAmount: '0.00000000',
      status: RepaymentStatus.SCHEDULED,
    } as LoanRepayment;
    const loan = {
      id: 'loan-1',
      userId: 'user-1',
      status: LoanStatus.ACTIVE,
      repayments: [second, first],
    } as LoanApplication;
    loanRepo.findOne.mockResolvedValue(loan);
    usersService.findById.mockResolvedValue({ balances: { XLM: 100 } } as User);
    queryRunner.manager.find
      .mockResolvedValueOnce([first, second])
      .mockResolvedValueOnce([first, second]);
    queryRunner.manager.findOne.mockResolvedValue({
      balances: { XLM: 100 },
    });

    await expect(
      service.repayLoan('user-1', 'loan-1', { amount: 80 }),
    ).resolves.toMatchObject({
      amountApplied: 80,
      repayment: { id: 'repayment-2', paidAmount: '20.00000000' },
    });

    expect(first).toMatchObject({
      status: RepaymentStatus.PAID,
      paidAmount: '60.00000000',
    });
    expect(second).toMatchObject({
      status: RepaymentStatus.PARTIAL,
      paidAmount: '20.00000000',
    });
    expect(queryRunner.manager.update).toHaveBeenCalledWith('users', 'user-1', {
      balances: { XLM: 20 },
    });
    expect(queryRunner.commitTransaction).toHaveBeenCalled();
  });

  it('rejects approval and rejection when an application is not pending', async () => {
    loanRepo.findOne.mockResolvedValue({
      id: 'loan-1',
      status: LoanStatus.ACTIVE,
    } as LoanApplication);

    await expect(
      service.adminApproveLoan('admin-1', 'loan-1', {
        approvedAmount: 100,
        interestRatePercent: 0,
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.adminRejectLoan('admin-1', 'loan-1', {}),
    ).rejects.toThrow(BadRequestException);
    expect(queryRunner.startTransaction).not.toHaveBeenCalled();
    expect(loanRepo.save).not.toHaveBeenCalled();
  });

  it('applies at most one overdue penalty during a UTC calendar day', async () => {
    const now = new Date();
    const repayment = {
      id: 'repayment-1',
      status: RepaymentStatus.OVERDUE,
      totalDue: '100.00000000',
      penaltyAmount: '0.00000000',
      paidAmount: '0.00000000',
      lastPenaltyAppliedAt: now,
      loan: { id: 'loan-1', status: LoanStatus.ACTIVE },
    } as LoanRepayment;
    repaymentRepo.find.mockResolvedValue([repayment]);

    await service.applyOverduePenalties();

    expect(repaymentRepo.save).not.toHaveBeenCalled();
    expect(loanRepo.save).not.toHaveBeenCalled();
  });

  it('defaults a loan after seven overdue days and opens a compliance flag', async () => {
    const repayment = {
      id: 'repayment-1',
      status: RepaymentStatus.OVERDUE,
      dueDate: new Date(Date.now() - 10 * 86_400_000)
        .toISOString()
        .slice(0, 10),
      totalDue: '100.00000000',
      penaltyAmount: '0.00000000',
      paidAmount: '0.00000000',
      lastPenaltyAppliedAt: null,
      loan: { id: 'loan-1', userId: 'user-1', status: LoanStatus.ACTIVE },
    } as LoanRepayment;
    repaymentRepo.find.mockResolvedValue([repayment]);
    repaymentRepo.save.mockImplementation(async (value) => value);
    loanRepo.save.mockImplementation(async (value) => value);

    await service.applyOverduePenalties();

    expect(loanRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ status: LoanStatus.DEFAULTED }),
    );
    expect(complianceFlagRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        rule: 'LOAN_DEFAULT',
      }),
    );
  });

  it('cures a default when payment clears the overdue instalment', async () => {
    const overdue = {
      id: 'repayment-1',
      dueDate: '2026-01-01',
      totalDue: '60.00000000',
      paidAmount: '0.00000000',
      status: RepaymentStatus.OVERDUE,
    } as LoanRepayment;
    const next = {
      id: 'repayment-2',
      dueDate: '2026-02-01',
      totalDue: '60.00000000',
      paidAmount: '0.00000000',
      status: RepaymentStatus.SCHEDULED,
    } as LoanRepayment;
    const loan = {
      id: 'loan-1',
      userId: 'user-1',
      status: LoanStatus.DEFAULTED,
      repayments: [overdue, next],
    } as LoanApplication;
    loanRepo.findOne.mockResolvedValue(loan);
    usersService.findById.mockResolvedValue({ balances: { XLM: 100 } } as User);
    queryRunner.manager.find
      .mockResolvedValueOnce([overdue, next])
      .mockResolvedValueOnce([overdue, next]);
    queryRunner.manager.findOne.mockResolvedValue({
      balances: { XLM: 100 },
    });

    await service.repayLoan('user-1', 'loan-1', { amount: 70 });

    expect(queryRunner.manager.update).toHaveBeenCalledWith(
      LoanApplication,
      'loan-1',
      { status: LoanStatus.ACTIVE },
    );
    expect(loan.status).toBe(LoanStatus.ACTIVE);
  });
});
