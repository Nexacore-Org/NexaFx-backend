import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import {
  LoanApplication,
  LoanStatus,
} from './entities/loan-application.entity';
import {
  LoanRepayment,
  RepaymentStatus,
} from './entities/loan-repayment.entity';
import {
  ComplianceFlag,
  ComplianceFlagStatus,
} from '../modules/compliance/entities/compliance-flag.entity';
import { CreditScoringService } from './credit-scoring.service';
import { UsersService } from '../users/users.service';
import {
  ApplyLoanDto,
  RepayLoanDto,
  AdminApproveLoanDto,
  AdminRejectLoanDto,
} from './dto/loan.dto';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../transactions/entities/transaction.entity';
import {
  LedgerEntry,
  LedgerAccountType,
  LedgerDirection,
} from '../ledger/entities/ledger-entry.entity';
import { User, UserKycTier } from '../users/user.entity';
import Decimal from 'decimal.js';

const MIN_CREDIT_SCORE = 40;
const DAILY_PENALTY_RATE = 0.005;
const DEFAULT_AFTER_OVERDUE_DAYS = 7;

@Injectable()
export class LoansService {
  private readonly logger = new Logger(LoansService.name);

  constructor(
    @InjectRepository(LoanApplication)
    private readonly loanRepo: Repository<LoanApplication>,
    @InjectRepository(LoanRepayment)
    private readonly repaymentRepo: Repository<LoanRepayment>,
    @InjectRepository(ComplianceFlag)
    private readonly complianceFlagRepo: Repository<ComplianceFlag>,
    @InjectRepository(Transaction)
    private readonly transactionRepo: Repository<Transaction>,
    private readonly creditScoringService: CreditScoringService,
    private readonly usersService: UsersService,
    private readonly dataSource: DataSource,
  ) {}

  async applyForLoan(
    userId: string,
    dto: ApplyLoanDto,
  ): Promise<LoanApplication> {
    const user = await this.usersService.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    if (user.kycTier !== UserKycTier.ENHANCED) {
      throw new ForbiddenException(
        'ENHANCED KYC verification is required to apply for a loan',
      );
    }

    const maxLoanAmount = Number(process.env.LOAN_MAX_AMOUNT || '10000');
    if (dto.requestedAmount > maxLoanAmount) {
      throw new BadRequestException(`Requested amount exceeds maximum loan amount of ${maxLoanAmount}`);
    }

    const existing = await this.loanRepo.findOne({
      where: {
        userId,
        status: In([LoanStatus.PENDING, LoanStatus.ACTIVE, LoanStatus.DEFAULTED]),
      },
    });
    if (existing) {
      throw new ConflictException('User already has an active or pending loan');
    }

    const creditScore = await this.creditScoringService.score(userId);

    if (creditScore < MIN_CREDIT_SCORE) {
      const rejected = this.loanRepo.create({
        userId,
        requestedAmount: dto.requestedAmount.toString(),
        currency: 'XLM',
        termDays: dto.termDays,
        interestRatePercent: '0',
        status: LoanStatus.REJECTED,
        creditScore,
        rejectionReason: `Credit score ${creditScore} is below minimum required score of ${MIN_CREDIT_SCORE}`,
      });
      return this.loanRepo.save(rejected);
    }

    const application = this.loanRepo.create({
      userId,
      requestedAmount: dto.requestedAmount.toString(),
      currency: 'XLM',
      termDays: dto.termDays,
      interestRatePercent: '0',
      status: LoanStatus.PENDING,
      creditScore,
    });

    return this.loanRepo.save(application);
  }

  async getUserLoans(userId: string): Promise<LoanApplication[]> {
    return this.loanRepo.find({
      where: { userId },
      relations: ['repayments'],
      order: { createdAt: 'DESC' },
    });
  }

  async getLoanById(userId: string, loanId: string): Promise<LoanApplication> {
    const loan = await this.loanRepo.findOne({
      where: { id: loanId, userId },
      relations: ['repayments'],
    });
    if (!loan) throw new NotFoundException('Loan not found');
    return loan;
  }

  async repayLoan(
    userId: string,
    loanId: string,
    dto: RepayLoanDto,
  ): Promise<{
    message: string;
    repayment: LoanRepayment;
    amountApplied: number;
  }> {
    const loan = await this.loanRepo.findOne({
      where: { id: loanId, userId },
      relations: ['repayments'],
    });
    if (!loan) throw new NotFoundException('Loan not found');
    if (
      loan.status !== LoanStatus.ACTIVE &&
      loan.status !== LoanStatus.DEFAULTED
    ) {
      throw new BadRequestException(
        'Only ACTIVE or DEFAULTED loans can be repaid',
      );
    }

    const user = await this.usersService.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    const balance = new Decimal((user.balances?.['XLM'] ?? 0).toString());
    if (balance.lt(dto.amount)) {
      throw new BadRequestException(
        `Insufficient XLM balance. Available: ${balance.toFixed(8)}, required: ${dto.amount}`,
      );
    }

    const pendingRepayments = loan.repayments
      .filter(
        (r) =>
          r.status === RepaymentStatus.SCHEDULED ||
          r.status === RepaymentStatus.PARTIAL ||
          r.status === RepaymentStatus.OVERDUE,
      )
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

    if (pendingRepayments.length === 0) {
      throw new BadRequestException('No outstanding repayments');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lockedRepayments = await queryRunner.manager.find(LoanRepayment, {
        where: { id: In(pendingRepayments.map((r) => r.id)) },
        order: { dueDate: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      if (lockedRepayments.length === 0) {
        throw new BadRequestException('No outstanding repayments');
      }

      const lockedUser = await queryRunner.manager.findOne(User, {
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedUser) {
        throw new NotFoundException('User not found');
      }

      const freshBalance = new Decimal(
        (lockedUser.balances?.['XLM'] ?? 0).toString(),
      );
      const requestedAmount = new Decimal(dto.amount);
      if (freshBalance.lt(requestedAmount)) {
        throw new BadRequestException(
          `Insufficient XLM balance. Available: ${freshBalance.toFixed(8)}, required: ${dto.amount}`,
        );
      }

      let remainingPayment = new Decimal(dto.amount);
      let amountApplied = new Decimal(0);
      let lastRepayment = lockedRepayments[0];

      for (const lockedRepayment of lockedRepayments) {
        if (remainingPayment.lte(0)) break;
        if (
          lockedRepayment.status === RepaymentStatus.PAID ||
          lockedRepayment.status === RepaymentStatus.WAIVED
        ) {
          continue;
        }

        const totalDue = new Decimal(lockedRepayment.totalDue);
        const paidAmount = new Decimal(lockedRepayment.paidAmount);
        const remainingDue = totalDue.minus(paidAmount);
        if (remainingDue.lte(0)) continue;

        const payAmount = Decimal.min(remainingPayment, remainingDue);
        const newPaidAmount = paidAmount.plus(payAmount);
        const wasOverdue =
          lockedRepayment.status === RepaymentStatus.OVERDUE;

        lockedRepayment.paidAmount = newPaidAmount.toFixed(8);
        lockedRepayment.status = newPaidAmount.gte(totalDue)
          ? RepaymentStatus.PAID
          : wasOverdue
            ? RepaymentStatus.OVERDUE
            : RepaymentStatus.PARTIAL;

        if (lockedRepayment.status === RepaymentStatus.PAID) {
          lockedRepayment.paidAt = new Date();
        }

        await queryRunner.manager.save(LoanRepayment, lockedRepayment);

        const tx = queryRunner.manager.create(Transaction, {
          userId,
          type: TransactionType.LOAN_REPAYMENT,
          amount: payAmount.toFixed(8),
          currency: 'XLM',
          status: TransactionStatus.SUCCESS,
          metadata: { loanId, repaymentId: lockedRepayment.id },
        });
        const savedTx = await queryRunner.manager.save(Transaction, tx);

        await queryRunner.manager.save(LedgerEntry, [
          queryRunner.manager.create(LedgerEntry, {
            transactionId: savedTx.id,
            accountType: LedgerAccountType.USER,
            direction: LedgerDirection.DEBIT,
            amount: payAmount.toFixed(8),
            currency: 'XLM',
          }),
          queryRunner.manager.create(LedgerEntry, {
            transactionId: savedTx.id,
            accountType: LedgerAccountType.PLATFORM_ASSET,
            direction: LedgerDirection.CREDIT,
            amount: payAmount.toFixed(8),
            currency: 'XLM',
          }),
        ]);

        remainingPayment = remainingPayment.minus(payAmount);
        amountApplied = amountApplied.plus(payAmount);
        lastRepayment = lockedRepayment;
      }

      if (amountApplied.lte(0)) {
        throw new BadRequestException('No outstanding repayments');
      }

      await queryRunner.manager.update('users', userId, {
        balances: {
          ...lockedUser.balances,
          XLM: freshBalance.minus(amountApplied).toNumber(),
        },
      });

      const allRepayments = await queryRunner.manager.find(LoanRepayment, {
        where: { loanId },
      });
      const allPaid = allRepayments.every(
        (r) =>
          r.status === RepaymentStatus.PAID ||
          r.status === RepaymentStatus.WAIVED,
      );
      const hasOverdue = allRepayments.some(
        (r) => r.status === RepaymentStatus.OVERDUE,
      );

      if (allPaid) {
        await queryRunner.manager.update(LoanApplication, loanId, {
          status: LoanStatus.REPAID,
        });
        loan.status = LoanStatus.REPAID;
      } else if (loan.status === LoanStatus.DEFAULTED && !hasOverdue) {
        await queryRunner.manager.update(LoanApplication, loanId, {
          status: LoanStatus.ACTIVE,
        });
        loan.status = LoanStatus.ACTIVE;
      }

      await queryRunner.commitTransaction();

      return {
        message: 'Repayment recorded successfully',
        repayment: lastRepayment,
        amountApplied: amountApplied.toNumber(),
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ── Admin methods ───────────────────────────────────────────────────────────

  async adminGetLoans(
    page = 1,
    limit = 20,
  ): Promise<{ data: LoanApplication[]; total: number }> {
    const [data, total] = await this.loanRepo.findAndCount({
      relations: ['user'],
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { data, total };
  }

  async adminApproveLoan(
    adminId: string,
    loanId: string,
    dto: AdminApproveLoanDto,
  ): Promise<LoanApplication> {
    const loan = await this.loanRepo.findOne({
      where: { id: loanId },
      relations: ['repayments'],
    });
    if (!loan) throw new NotFoundException('Loan not found');
    if (loan.status !== LoanStatus.PENDING) {
      throw new BadRequestException('Only PENDING loans can be approved');
    }
    const maxLoanAmount = Number(process.env.LOAN_MAX_AMOUNT || '10000');
    if (dto.approvedAmount > Number(loan.requestedAmount)) {
      throw new BadRequestException('approvedAmount cannot exceed requestedAmount');
    }
    if (dto.approvedAmount > maxLoanAmount) {
      throw new BadRequestException(`approvedAmount exceeds maximum loan amount of ${maxLoanAmount}`);
    }

    const user = await this.usersService.findById(loan.userId);
    if (!user) throw new NotFoundException('Loan applicant not found');

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // The PENDING check above ran on an unlocked read, so re-read the row
      // under a write lock: two concurrent approvals must not both disburse.
      const lockedLoan = await queryRunner.manager.findOne(LoanApplication, {
        where: { id: loanId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedLoan || lockedLoan.status !== LoanStatus.PENDING) {
        throw new BadRequestException('Only PENDING loans can be approved');
      }

      const now = new Date();
      const dueDate = new Date(
        now.getTime() + loan.termDays * 24 * 60 * 60 * 1000,
      );

      // Update loan to ACTIVE
      loan.status = LoanStatus.ACTIVE;
      loan.approvedAmount = dto.approvedAmount.toString();
      loan.interestRatePercent = dto.interestRatePercent.toString();
      loan.reviewedBy = adminId;
      loan.disbursedAt = now;
      loan.dueDate = dueDate;

      await queryRunner.manager.save(LoanApplication, loan);

      // Credit the balance computed from the locked user row
      const lockedUser = await queryRunner.manager.findOne(User, {
        where: { id: loan.userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedUser) {
        throw new NotFoundException('Loan applicant not found');
      }

      const currentBalance = new Decimal(
        (lockedUser.balances?.['XLM'] ?? 0).toString(),
      );
      const newBalance = currentBalance.plus(dto.approvedAmount);
      await queryRunner.manager.update('users', loan.userId, {
        balances: { ...lockedUser.balances, XLM: newBalance.toNumber() },
      });

      // Create internal transaction record for disbursement
      const tx = queryRunner.manager.create(Transaction, {
        userId: loan.userId,
        type: TransactionType.LOAN_DISBURSEMENT,
        amount: dto.approvedAmount.toFixed(8),
        currency: 'XLM',
        status: TransactionStatus.SUCCESS,
        metadata: { loanId: loan.id, approvedBy: adminId },
      });
      const savedTx = await queryRunner.manager.save(Transaction, tx);

      // Ledger: USER CREDIT + PLATFORM_LIABILITY DEBIT
      await queryRunner.manager.save(LedgerEntry, [
        queryRunner.manager.create(LedgerEntry, {
          transactionId: savedTx.id,
          accountType: LedgerAccountType.USER,
          direction: LedgerDirection.CREDIT,
          amount: dto.approvedAmount.toFixed(8),
          currency: 'XLM',
        }),
        queryRunner.manager.create(LedgerEntry, {
          transactionId: savedTx.id,
          accountType: LedgerAccountType.PLATFORM_LIABILITY,
          direction: LedgerDirection.DEBIT,
          amount: dto.approvedAmount.toFixed(8),
          currency: 'XLM',
        }),
      ]);

      // Build repayment schedule
      const repayments = this.buildRepaymentSchedule(loan, dto);
      for (const repayment of repayments) {
        await queryRunner.manager.save(LoanRepayment, repayment);
      }

      await queryRunner.commitTransaction();

      return queryRunner.manager.findOne(LoanApplication, {
        where: { id: loanId },
        relations: ['repayments'],
      }) as Promise<LoanApplication>;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  async adminRejectLoan(
    adminId: string,
    loanId: string,
    dto: AdminRejectLoanDto,
  ): Promise<LoanApplication> {
    return this.dataSource.transaction(async (manager) => {
      const loan = await manager.findOne(LoanApplication, {
        where: { id: loanId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!loan) throw new NotFoundException('Loan not found');
      if (loan.status !== LoanStatus.PENDING) {
        throw new BadRequestException('Only PENDING loans can be rejected');
      }

      loan.status = LoanStatus.REJECTED;
      loan.reviewedBy = adminId;
      loan.rejectionReason = dto.reason ?? 'Application rejected by admin';
      return manager.save(LoanApplication, loan);
    });
  }

  // ── Cron-called methods ────────────────────────────────────────────────────

  async processScheduledRepayments(): Promise<void> {
    const today = new Date().toISOString().split('T')[0];

    const dueRepayments = await this.repaymentRepo
      .createQueryBuilder('r')
      .innerJoinAndSelect('r.loan', 'loan')
      .where('r.status IN (:...statuses)', {
        statuses: [RepaymentStatus.SCHEDULED, RepaymentStatus.OVERDUE],
      })
      .andWhere('r.dueDate <= :today', { today })
      .getMany();

    for (const repayment of dueRepayments) {
      try {
        await this.autoDebitRepayment(repayment);
      } catch (err) {
        this.logger.error(
          `Failed to auto-debit repayment ${repayment.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  async applyOverduePenalties(): Promise<void> {
    const overdueRepayments = await this.repaymentRepo.find({
      where: { status: RepaymentStatus.OVERDUE },
      relations: ['loan'],
    });

    for (const repayment of overdueRepayments) {
      try {
        // A defaulted loan stops accruing: the borrower must not face a debt
        // that grows forever.
        if (repayment.loan?.status === LoanStatus.DEFAULTED) {
          continue;
        }

        const now = new Date();

        // At most one penalty per calendar day, however often the cron runs.
        if (
          repayment.lastPenaltyAppliedAt &&
          this.isSameUtcDay(repayment.lastPenaltyAppliedAt, now)
        ) {
          continue;
        }

        const overdueSince = await this.getOverdueSinceDays(repayment);

        // Penalise principal + interest only: charging a percentage of
        // totalDue made each run compound on the penalties of the last.
        const base = Decimal.max(
          new Decimal(repayment.totalDue)
            .minus(repayment.penaltyAmount)
            .minus(repayment.paidAmount),
          0,
        );
        const dailyPenalty = base
          .mul(DAILY_PENALTY_RATE)
          .toDecimalPlaces(8, Decimal.ROUND_HALF_UP);

        repayment.penaltyAmount = new Decimal(repayment.penaltyAmount)
          .plus(dailyPenalty)
          .toFixed(8);
        repayment.totalDue = new Decimal(repayment.totalDue)
          .plus(dailyPenalty)
          .toFixed(8);
        repayment.lastPenaltyAppliedAt = now;
        await this.repaymentRepo.save(repayment);

        // After 7 days: default the loan
        if (overdueSince >= DEFAULT_AFTER_OVERDUE_DAYS) {
          await this.defaultLoan(repayment.loan);
        }
      } catch (err) {
        this.logger.error(
          `Failed to apply penalty for repayment ${repayment.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  /** True when both timestamps fall on the same UTC calendar day. */
  private isSameUtcDay(a: Date, b: Date): boolean {
    return (
      a.getUTCFullYear() === b.getUTCFullYear() &&
      a.getUTCMonth() === b.getUTCMonth() &&
      a.getUTCDate() === b.getUTCDate()
    );
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private buildRepaymentSchedule(
    loan: LoanApplication,
    dto: AdminApproveLoanDto,
  ): Partial<LoanRepayment>[] {
    const instalments = loan.termDays === 30 ? 1 : loan.termDays / 30;
    const principalTotal = new Decimal(dto.approvedAmount);
    // Every instalment but the last is rounded down; the last one takes the
    // remainder, so the principal sums to exactly the approved amount
    // (3 x 33.33333333 !== 100).
    const principalPerInstalment = principalTotal
      .div(instalments)
      .toDecimalPlaces(8, Decimal.ROUND_DOWN);
    const monthlyRate = new Decimal(dto.interestRatePercent).div(100).div(12);
    const interestPerInstalment = principalTotal
      .mul(monthlyRate)
      .toDecimalPlaces(8, Decimal.ROUND_HALF_UP);

    const repayments: Partial<LoanRepayment>[] = [];
    const startDate = new Date();
    let allocated = new Decimal(0);

    for (let i = 1; i <= instalments; i++) {
      const dueDate = new Date(
        startDate.getTime() + i * 30 * 24 * 60 * 60 * 1000,
      );
      const isLastInstalment = i === instalments;
      const principal = isLastInstalment
        ? principalTotal.minus(allocated)
        : principalPerInstalment;
      allocated = allocated.plus(principal);
      const totalDue = principal.plus(interestPerInstalment);

      repayments.push({
        loanId: loan.id,
        dueDate: dueDate.toISOString().split('T')[0],
        principalAmount: principal.toFixed(8),
        interestAmount: interestPerInstalment.toFixed(8),
        penaltyAmount: '0.00000000',
        totalDue: totalDue.toFixed(8),
        paidAmount: '0.00000000',
        status: RepaymentStatus.SCHEDULED,
        paidAt: null,
        lastPenaltyAppliedAt: null,
      });
    }

    return repayments;
  }

  private async autoDebitRepayment(repayment: LoanRepayment): Promise<void> {
    const loan = repayment.loan;
    if (
      loan.status !== LoanStatus.ACTIVE &&
      loan.status !== LoanStatus.DEFAULTED
    ) {
      return;
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lockedRepayment = await queryRunner.manager.findOne(LoanRepayment, {
        where: { id: repayment.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedRepayment) {
        await queryRunner.rollbackTransaction();
        return;
      }
      if (
        lockedRepayment.status === RepaymentStatus.PAID ||
        lockedRepayment.status === RepaymentStatus.WAIVED
      ) {
        await queryRunner.rollbackTransaction();
        return;
      }

      const lockedUser = await queryRunner.manager.findOne(User, {
        where: { id: loan.userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedUser) {
        await queryRunner.rollbackTransaction();
        return;
      }

      const amountDue = new Decimal(lockedRepayment.totalDue).minus(
        lockedRepayment.paidAmount,
      );
      if (amountDue.lte(0)) {
        await queryRunner.rollbackTransaction();
        return;
      }

      const freshBalance = new Decimal(
        (lockedUser.balances?.['XLM'] ?? 0).toString(),
      );
      if (freshBalance.lt(amountDue)) {
        lockedRepayment.status = RepaymentStatus.OVERDUE;
        await queryRunner.manager.save(LoanRepayment, lockedRepayment);
        await queryRunner.commitTransaction();
        this.logger.warn(
          `Repayment ${repayment.id} marked OVERDUE — insufficient balance`,
        );
        return;
      }

      const newBalance = freshBalance.minus(amountDue);
      await queryRunner.manager.update('users', loan.userId, {
        balances: { ...lockedUser.balances, XLM: newBalance.toNumber() },
      });

      const tx = queryRunner.manager.create(Transaction, {
        userId: loan.userId,
        type: TransactionType.LOAN_REPAYMENT,
        amount: amountDue.toFixed(8),
        currency: 'XLM',
        status: TransactionStatus.SUCCESS,
        metadata: { loanId: loan.id, repaymentId: repayment.id, auto: true },
      });
      const savedTx = await queryRunner.manager.save(Transaction, tx);

      await queryRunner.manager.save(LedgerEntry, [
        queryRunner.manager.create(LedgerEntry, {
          transactionId: savedTx.id,
          accountType: LedgerAccountType.USER,
          direction: LedgerDirection.DEBIT,
          amount: amountDue.toFixed(8),
          currency: 'XLM',
        }),
        queryRunner.manager.create(LedgerEntry, {
          transactionId: savedTx.id,
          accountType: LedgerAccountType.PLATFORM_ASSET,
          direction: LedgerDirection.CREDIT,
          amount: amountDue.toFixed(8),
          currency: 'XLM',
        }),
      ]);

      lockedRepayment.paidAmount = new Decimal(lockedRepayment.totalDue).toFixed(8);
      lockedRepayment.status = RepaymentStatus.PAID;
      lockedRepayment.paidAt = new Date();
      await queryRunner.manager.save(LoanRepayment, lockedRepayment);

      const allRepayments = await queryRunner.manager.find(LoanRepayment, {
        where: { loanId: loan.id },
      });
      const allPaid = allRepayments.every(
        (r) =>
          r.status === RepaymentStatus.PAID ||
          r.status === RepaymentStatus.WAIVED,
      );
      const hasOverdue = allRepayments.some(
        (r) => r.status === RepaymentStatus.OVERDUE,
      );
      if (allPaid) {
        await queryRunner.manager.update(LoanApplication, loan.id, {
          status: LoanStatus.REPAID,
        });
      } else if (loan.status === LoanStatus.DEFAULTED && !hasOverdue) {
        await queryRunner.manager.update(LoanApplication, loan.id, {
          status: LoanStatus.ACTIVE,
        });
        loan.status = LoanStatus.ACTIVE;
      }

      await queryRunner.commitTransaction();
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  private async getOverdueSinceDays(repayment: LoanRepayment): Promise<number> {
    // dueDate is a date string 'YYYY-MM-DD'
    const due = new Date(repayment.dueDate);
    const now = new Date();
    const diff = now.getTime() - due.getTime();
    return Math.floor(diff / (24 * 60 * 60 * 1000));
  }

  private async defaultLoan(loan: LoanApplication): Promise<void> {
    if (loan.status === LoanStatus.DEFAULTED) return;

    loan.status = LoanStatus.DEFAULTED;
    await this.loanRepo.save(loan);

    await this.complianceFlagRepo.save(
      this.complianceFlagRepo.create({
        userId: loan.userId,
        rule: 'LOAN_DEFAULT',
        riskScore: 50,
        details: {
          loanId: loan.id,
          reason: `Loan ${loan.id} defaulted after ${DEFAULT_AFTER_OVERDUE_DAYS} days overdue`,
        },
        status: ComplianceFlagStatus.OPEN,
      }),
    );

    this.logger.warn(`Loan ${loan.id} defaulted for user ${loan.userId}`);
  }
}
