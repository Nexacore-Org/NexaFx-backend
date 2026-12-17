import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Repository,
  Between,
  ILike,
  MoreThanOrEqual,
  LessThanOrEqual,
} from 'typeorm';
import { User, UserRole, UserPlan } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../transactions/entities/transaction.entity';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { AuditAction } from '../audit-logs/enums/audit-action.enum';
import { UserQueryDto } from './dto/user-query.dto';
import { UpdateUserRoleDto } from './dto/update-user-role.dto';
import { AdminTransactionQueryDto } from './dto/admin-transaction-query.dto';
import { PlatformMetricsDto } from './dto/platform-metrics.dto';
import {
  startOfDay,
  startOfWeek,
  startOfMonth,
  subDays,
  format,
  eachDayOfInterval,
  parseISO,
} from 'date-fns';
import { MetricsQueryDto } from './dto/metrics-query.dto';
import * as csv from 'fast-csv';
import { OverrideTransactionDto } from './dto/override-transaction.dto';
import { Response } from 'express';
import { KycRecord, KycStatus } from '../kyc/entities/kyc.entity';
import { RateAlert } from '../rate-alerts/entities/rate-alert.entity';
import { AuditLog } from '../audit-logs/entities/audit-log.entity';
import { AdminAuditLogsQueryDto } from './dto/admin-audit-logs-query.dto';
import { Logger } from '@nestjs/common';
import {
  DataRequest,
  DataRequestStatus,
} from '../users/entities/data-request.entity';
import { UpdateUserPlanDto } from './dto/update-user-plan.dto';
import { TransactionLimitService } from '../transactions/services/transaction-limit.service';
import { UserKycTier } from '../users/user.entity';
import { BackupManifestService } from './services/backup-manifest.service';
import {
  PatchTransactionLimitDto,
  UpsertTransactionLimitDto,
} from './dto/transaction-limit.dto';
import {
  MigrationSnapshot,
  SnapshotStatus,
} from '../database/entities/migration-snapshot.entity';
import { DataSource } from 'typeorm';
import { TransactionsService } from '../transactions/services/transaction.service';
import {
  DataRequestFilterDto,
  DataRequestQueryDto,
} from './dto/data-request-query.dto';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(DataRequest)
    private readonly dataRequestRepository: Repository<DataRequest>,
    @InjectRepository(KycRecord)
    private readonly kycRepository: Repository<KycRecord>,
    @InjectRepository(RateAlert)
    private readonly rateAlertRepository: Repository<RateAlert>,
    @InjectRepository(AuditLog)
    private readonly auditLogRepository: Repository<AuditLog>,
    private readonly auditLogsService: AuditLogsService,
    private readonly transactionLimitService: TransactionLimitService,
    private readonly backupManifestService: BackupManifestService,
    @InjectRepository(MigrationSnapshot)
    private readonly migrationSnapshotRepository: Repository<MigrationSnapshot>,
    private readonly dataSource: DataSource,
    private readonly transactionsService: TransactionsService,
    private readonly usersService: UsersService,
  ) {}

  async listTransactionLimits() {
    return this.transactionLimitService.listLimits();
  }

  async upsertTransactionLimit(dto: UpsertTransactionLimitDto) {
    return this.transactionLimitService.upsertLimit(dto.tier, {
      dailyLimitUsd: dto.dailyLimitUsd,
      monthlyLimitUsd: dto.monthlyLimitUsd,
      singleTxLimitUsd: dto.singleTxLimitUsd,
    });
  }

  async patchTransactionLimit(
    tier: UserKycTier,
    dto: PatchTransactionLimitDto,
  ) {
    return this.transactionLimitService.upsertLimit(tier, {
      dailyLimitUsd: dto.dailyLimitUsd,
      monthlyLimitUsd: dto.monthlyLimitUsd,
      singleTxLimitUsd: dto.singleTxLimitUsd,
    });
  }

  async getPlatformMetrics(
    query: MetricsQueryDto = {},
  ): Promise<PlatformMetricsDto> {
    const { from, to } = query;
    const now = new Date();

    // Default to last 30 days if no range provided
    const fromDate = from ? parseISO(from) : subDays(now, 30);
    const toDate = to ? parseISO(to) : now;

    // Validate date range
    if (fromDate > toDate) {
      throw new BadRequestException('From date cannot be after to date');
    }

    // Prevent excessively large ranges
    const daysDiff = Math.ceil(
      (toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24),
    );
    if (daysDiff > 365) {
      throw new BadRequestException('Date range cannot exceed 365 days');
    }

    const todayStart = startOfDay(now);
    const weekStart = startOfWeek(now);
    const monthStart = startOfMonth(now);

    // User Metrics
    const totalUsers = await this.userRepository.count();
    const usersToday = await this.userRepository.count({
      where: { createdAt: MoreThanOrEqual(todayStart) },
    });
    const usersWeek = await this.userRepository.count({
      where: { createdAt: MoreThanOrEqual(weekStart) },
    });
    const usersMonth = await this.userRepository.count({
      where: { createdAt: MoreThanOrEqual(monthStart) },
    });

    // Transaction Metrics
    const totalTransactions = await this.transactionRepository.count();
    const currentMonthTransactions = await this.transactionRepository.count({
      where: { createdAt: MoreThanOrEqual(monthStart) },
    });
    const pendingTransactions = await this.transactionRepository.count({
      where: { status: TransactionStatus.PENDING },
    });

    // Calculate Volumes
    const volumes = await this.calculateTransactionVolumes();

    // KYC Metrics (Placeholder for future implementation)
    // Assuming KycRecord entity exists and has status 'PENDING'
    // const pendingKyc = await this.kycRepository.count({ where: { status: 'PENDING' } });
    const pendingKyc = 0; // Placeholder

    // Time-series data
    const dailySignups = await this.getDailySignups(fromDate, toDate);
    const dailyTransactionVolumes = await this.getDailyTransactionVolumes(
      fromDate,
      toDate,
    );

    return {
      users: {
        total: totalUsers,
        today: usersToday,
        thisWeek: usersWeek,
        thisMonth: usersMonth,
      },
      transactions: {
        totalCount: totalTransactions,
        currentMonthCount: currentMonthTransactions,
        pendingCount: pendingTransactions,
        volumes,
      },
      kyc: {
        pendingReviews: pendingKyc,
      },
      dailySignups,
      dailyTransactionVolumes,
    };
  }

  private async calculateTransactionVolumes() {
    const result = {
      deposits: { NGN: 0, USD: 0 },
      withdrawals: { NGN: 0, USD: 0 },
    };

    const aggregated = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select('transaction.type', 'type')
      .addSelect('transaction.currency', 'currency')
      .addSelect('SUM(transaction.amount)', 'total')
      .where('transaction.status = :status', {
        status: TransactionStatus.SUCCESS,
      })
      .groupBy('transaction.type')
      .addGroupBy('transaction.currency')
      .getRawMany();

    for (const record of aggregated) {
      const amount = parseFloat(record.total);
      if (record.type === TransactionType.DEPOSIT) {
        if (record.currency === 'NGN') result.deposits.NGN += amount;
        if (record.currency === 'USD') result.deposits.USD += amount;
      } else if (record.type === TransactionType.WITHDRAW) {
        if (record.currency === 'NGN') result.withdrawals.NGN += amount;
        if (record.currency === 'USD') result.withdrawals.USD += amount;
      }
    }

    return result;
  }

  private async getDailySignups(
    fromDate: Date,
    toDate: Date,
  ): Promise<{ date: string; count: number }[]> {
    const signups = await this.userRepository
      .createQueryBuilder('user')
      .select('DATE_TRUNC(\'day\', "createdAt")', 'date')
      .addSelect('COUNT(*)', 'count')
      .where('user.createdAt >= :fromDate', { fromDate })
      .andWhere('user.createdAt <= :toDate', { toDate })
      .groupBy('DATE_TRUNC(\'day\', "createdAt")')
      .orderBy('DATE_TRUNC(\'day\', "createdAt")', 'ASC')
      .getRawMany();

    // Fill in missing days with 0
    const allDays = eachDayOfInterval({ start: fromDate, end: toDate });
    const signupMap = new Map(
      signups.map((s) => [
        format(parseISO(s.date), 'yyyy-MM-dd'),
        parseInt(s.count),
      ]),
    );

    return allDays.map((day) => ({
      date: format(day, 'yyyy-MM-dd'),
      count: signupMap.get(format(day, 'yyyy-MM-dd')) || 0,
    }));
  }

  private async getDailyTransactionVolumes(
    fromDate: Date,
    toDate: Date,
  ): Promise<
    { date: string; depositVolume: number; withdrawalVolume: number }[]
  > {
    const volumes = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select('DATE_TRUNC(\'day\', "createdAt")', 'date')
      .addSelect('transaction.type', 'type')
      .addSelect('SUM(CAST(transaction.amount AS DECIMAL))', 'volume')
      .where('transaction.status = :status', {
        status: TransactionStatus.SUCCESS,
      })
      .andWhere('transaction.createdAt >= :fromDate', { fromDate })
      .andWhere('transaction.createdAt <= :toDate', { toDate })
      .groupBy('DATE_TRUNC(\'day\', "createdAt")')
      .addGroupBy('transaction.type')
      .orderBy('DATE_TRUNC(\'day\', "createdAt")', 'ASC')
      .getRawMany();

    // Fill in missing days with 0
    const allDays = eachDayOfInterval({ start: fromDate, end: toDate });
    const volumeMap = new Map<
      string,
      { deposit: number; withdrawal: number }
    >();

    volumes.forEach((v) => {
      const date = format(parseISO(v.date), 'yyyy-MM-dd');
      if (!volumeMap.has(date)) {
        volumeMap.set(date, { deposit: 0, withdrawal: 0 });
      }
      const dayVolumes = volumeMap.get(date)!;
      const volume = parseFloat(v.volume);
      if (v.type === TransactionType.DEPOSIT) {
        dayVolumes.deposit += volume;
      } else if (v.type === TransactionType.WITHDRAW) {
        dayVolumes.withdrawal += volume;
      }
    });

    return allDays.map((day) => {
      const dateStr = format(day, 'yyyy-MM-dd');
      const dayVolumes = volumeMap.get(dateStr) || {
        deposit: 0,
        withdrawal: 0,
      };
      return {
        date: dateStr,
        depositVolume: dayVolumes.deposit,
        withdrawalVolume: dayVolumes.withdrawal,
      };
    });
  }

  async exportMetrics(query: MetricsQueryDto = {}): Promise<string> {
    const metrics = await this.getPlatformMetrics(query);
    const { dailySignups, dailyTransactionVolumes } = metrics;

    // Combine data for CSV
    const csvData = dailySignups.map((signup) => {
      const volume = dailyTransactionVolumes.find(
        (v) => v.date === signup.date,
      );
      return {
        date: signup.date,
        signups: signup.count,
        depositVolume: volume?.depositVolume || 0,
        withdrawalVolume: volume?.withdrawalVolume || 0,
      };
    });

    // Generate CSV
    const csvString = csv.writeToString(csvData, { headers: true });
    return csvString;
  }

  async getUsers(query: UserQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      isVerified,
      role,
      startDate,
      endDate,
    } = query;
    const skip = (page - 1) * limit;

    const queryBuilder = this.userRepository.createQueryBuilder('user');

    if (search) {
      queryBuilder.andWhere(
        '(user.email ILIKE :search OR user.firstName ILIKE :search OR user.lastName ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (isVerified !== undefined) {
      queryBuilder.andWhere('user.isVerified = :isVerified', { isVerified });
    }

    if (role) {
      queryBuilder.andWhere('user.role = :role', { role });
    }

    if (startDate) {
      queryBuilder.andWhere('user.createdAt >= :startDate', { startDate });
    }

    if (endDate) {
      queryBuilder.andWhere('user.createdAt <= :endDate', { endDate });
    }

    queryBuilder.skip(skip).take(limit).orderBy('user.createdAt', 'DESC');

    const [users, total] = await queryBuilder.getManyAndCount();

    return {
      data: users.map((user) => ({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        isVerified: user.isVerified,
        isSuspended: user.isSuspended,
        createdAt: user.createdAt,
        walletPublicKey: user.walletPublicKey,
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getUserById(id: string) {
    // Load no relations: `kycRecords`/`transactions` are not relations on User,
    // so TypeORM threw EntityPropertyNotFoundError and every /admin/users/:id
    // action that goes through here returned a 500.
    const user = await this.userRepository.findOne({ where: { id } });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  async updateUserRole(
    id: string,
    updateDto: UpdateUserRoleDto,
    adminId: string,
  ) {
    const user = await this.getUserById(id);
    const touchesAdminTier = [user.role, updateDto.role].some(
      (role) => role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN,
    );

    if (touchesAdminTier) {
      throw new ForbiddenException(
        'Admin-tier role assignments must be managed through SUPER_ADMIN controls',
      );
    }

    if (user.role === updateDto.role) {
      return user;
    }

    const oldRole = user.role;
    user.role = updateDto.role;
    await this.userRepository.save(user);

    await this.auditLogsService.logAuthEvent(
      adminId,
      AuditAction.ROLE_CHANGE,
      {
        targetUserId: id,
        oldRole,
        newRole: user.role,
      },
      true,
    );

    return user;
  }

  async suspendUser(id: string, adminId: string, actorRole?: UserRole) {
    const user = await this.getUserById(id);

    if (id === adminId) {
      throw new BadRequestException('You cannot suspend your own account');
    }

    const targetIsAdminTier =
      user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
    if (targetIsAdminTier && actorRole !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException(
        'Only a SUPER_ADMIN can suspend an admin-tier account',
      );
    }

    if (user.role === UserRole.SUPER_ADMIN) {
      const activeSuperAdmins = await this.userRepository.count({
        where: { role: UserRole.SUPER_ADMIN, isSuspended: false },
      });
      if (activeSuperAdmins <= 1) {
        throw new BadRequestException(
          'The last active SUPER_ADMIN cannot be suspended',
        );
      }
    }

    if (user.isSuspended) {
      throw new BadRequestException('User is already suspended');
    }

    await this.usersService.bumpTokenVersion(id, { isSuspended: true });

    await this.auditLogsService.logAuthEvent(
      adminId,
      AuditAction.USER_SUSPENDED,
      { targetUserId: id },
      true,
    );

    return { message: 'User suspended successfully' };
  }

  async unsuspendUser(id: string, adminId: string, actorRole?: UserRole) {
    const user = await this.getUserById(id);

    if (id === adminId) {
      throw new BadRequestException('You cannot change your own status');
    }

    const targetIsAdminTier =
      user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
    if (targetIsAdminTier && actorRole !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException(
        'Only a SUPER_ADMIN can change an admin-tier account',
      );
    }

    if (!user.isSuspended) {
      throw new BadRequestException('User is not suspended');
    }

    user.isSuspended = false;
    await this.userRepository.save(user);

    await this.auditLogsService.logAuthEvent(
      adminId,
      AuditAction.USER_UNSUSPENDED,
      { targetUserId: id },
      true,
    );

    return { message: 'User unsuspended successfully' };
  }

  async getTransactions(query: AdminTransactionQueryDto) {
    const {
      page = 1,
      limit = 10,
      type,
      status,
      currency,
      userId,
      startDate,
      endDate,
    } = query;
    const skip = (page - 1) * limit;

    const queryBuilder =
      this.transactionRepository.createQueryBuilder('transaction');

    if (type) {
      queryBuilder.andWhere('transaction.type = :type', { type });
    }

    if (status) {
      queryBuilder.andWhere('transaction.status = :status', { status });
    }

    if (currency) {
      queryBuilder.andWhere('transaction.currency = :currency', { currency });
    }

    if (userId) {
      queryBuilder.andWhere('transaction.userId = :userId', { userId });
    }

    if (startDate) {
      queryBuilder.andWhere('transaction.createdAt >= :startDate', {
        startDate,
      });
    }

    if (endDate) {
      queryBuilder.andWhere('transaction.createdAt <= :endDate', { endDate });
    }

    queryBuilder
      .leftJoinAndSelect('transaction.user', 'user') // Include user details
      .skip(skip)
      .take(limit)
      .orderBy('transaction.createdAt', 'DESC');

    const [transactions, total] = await queryBuilder.getManyAndCount();

    return {
      data: transactions,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Override transaction status (admin-only)
   * Allows admin to set transaction status to SUCCESS, FAILED, or CANCELLED
   * Requires a reason for audit compliance
   */
  async overrideTransactionStatus(
    transactionId: string,
    overrideDto: OverrideTransactionDto,
    adminId: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<Transaction> {
    const { status, reason } = overrideDto;

    // Admin cannot override to PENDING - only SUCCESS, FAILED, or CANCELLED
    if (status === TransactionStatus.PENDING) {
      throw new BadRequestException(
        'Admin override cannot set status to PENDING. Only SUCCESS, FAILED, or CANCELLED are allowed.',
      );
    }

    // One implementation for every manual status change: it enforces the
    // transition table (409 on illegal moves) and applies the same balance and
    // ledger effects as verifyTransaction, atomically.
    const transaction = await this.transactionsService.updateTransactionStatus(
      transactionId,
      status,
      adminId,
      reason,
      ipAddress,
      userAgent,
    );

    this.logger.log(
      `Transaction ${transactionId} status overridden by admin ${adminId} to ${status}. Reason: ${reason}`,
    );

    return transaction;
  }

  async updateUserPlan(
    id: string,
    updateDto: UpdateUserPlanDto,
    adminId: string,
    actorRole?: UserRole,
  ) {
    const user = await this.getUserById(id);

    // A plan change on an admin-tier account is an admin decision, so it takes
    // a SUPER_ADMIN — the same rule updateUserRole applies.
    const targetIsAdminTier =
      user.role === UserRole.ADMIN || user.role === UserRole.SUPER_ADMIN;
    if (targetIsAdminTier && actorRole !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException(
        'Only a SUPER_ADMIN can change the plan of an admin-tier account',
      );
    }

    if (user.plan === updateDto.plan) {
      return user;
    }

    const oldPlan = user.plan;
    user.plan = updateDto.plan;
    await this.userRepository.save(user);

    await this.auditLogsService.logAuthEvent(
      adminId,
      AuditAction.PLAN_CHANGE,
      {
        targetUserId: id,
        oldPlan,
        newPlan: user.plan,
      },
      true,
    );

    return user;
  }

  async getUserRequests(id: string, filters: DataRequestFilterDto) {
    const user = await this.getUserById(id);

    const query = this.dataRequestRepository
      .createQueryBuilder('dr')
      .where('dr."userId" = :userId', { userId: id })
      .orderBy('dr."requestedAt"', 'DESC');

    if (filters.type) {
      query.andWhere('dr.type = :type', { type: filters.type });
    }

    if (filters.status) {
      query.andWhere('dr.status = :status', { status: filters.status });
    }

    const requests = await query.getMany();
    return { userId: user.id, requests };
  }

  async processDataRequest(userId: string, requestId: string) {
    const user = await this.getUserById(userId);

    const request = await this.dataRequestRepository.findOne({
      where: { id: requestId, userId: user.id },
    });

    if (!request) {
      throw new NotFoundException('Data request not found');
    }

    if (request.status === DataRequestStatus.COMPLETE) {
      return { message: 'Request already processed', request };
    }

    request.status = DataRequestStatus.PROCESSING;
    await this.dataRequestRepository.save(request);

    // In a real implementation, processing would happen asynchronously
    // For now, mark as complete immediately
    request.status = DataRequestStatus.COMPLETE;
    request.completedAt = new Date();
    request.downloadUrl = `/api/data-exports/download/${request.id}`;
    request.expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await this.dataRequestRepository.save(request);

    await this.auditLogsService.logAuthEvent(
      user.id,
      AuditAction.DATA_EXPORT_PROCESSED,
      {
        requestId: request.id,
        type: request.type,
      },
      true,
    );

    return { message: 'Request processed successfully', request };
  }

  async cancelDataRequest(userId: string, requestId: string) {
    const user = await this.getUserById(userId);

    const request = await this.dataRequestRepository.findOne({
      where: { id: requestId, userId: user.id },
    });

    if (!request) {
      throw new NotFoundException('Data request not found');
    }

    if (request.status !== DataRequestStatus.PENDING) {
      throw new BadRequestException('Only pending requests can be cancelled');
    }

    request.status = DataRequestStatus.FAILED;
    request.completedAt = new Date();
    await this.dataRequestRepository.save(request);

    await this.auditLogsService.logAuthEvent(
      user.id,
      AuditAction.DATA_EXPORT_CANCELLED,
      {
        requestId: request.id,
        type: request.type,
      },
      true,
    );

    return { message: 'Request cancelled successfully', request };
  }

  async getAllRequests(filters: DataRequestQueryDto) {
    const query = this.dataRequestRepository
      .createQueryBuilder('dr')
      .leftJoinAndMapOne(
        'dr.user',
        User,
        'user',
        'user.id = dr.userId',
      )
      .select([
        'dr.id',
        'dr.userId',
        'dr.type',
        'dr.status',
        'dr.requestedAt',
        'dr.completedAt',
        'dr.hardDeletedAt',
        'dr.downloadUrl',
        'dr.expiresAt',
        'dr.createdAt',
        'dr.updatedAt',
        'user.id',
        'user.email',
        'user.firstName',
        'user.lastName',
      ])
      .orderBy('dr.requestedAt', 'DESC');

    if (filters.type) {
      query.andWhere('dr.type = :type', { type: filters.type });
    }

    if (filters.status) {
      query.andWhere('dr.status = :status', { status: filters.status });
    }

    const page = filters.page ?? 1;
    const limit = filters.limit ?? 20;
    const [requests, total] = await query
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return {
      requests,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getStats() {
    const date30DaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const totalUsers = await this.userRepository.count();
    const newUsers30Days = await this.userRepository.count({
      where: { createdAt: MoreThanOrEqual(date30DaysAgo) },
    });

    const totalTransactions = await this.transactionRepository.count();
    const volumes = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select('transaction.currency', 'currency')
      .addSelect('SUM(CAST(transaction.amount AS DECIMAL))', 'volume')
      .where('transaction.createdAt >= :date30DaysAgo', { date30DaysAgo })
      .andWhere('transaction.status = :status', {
        status: TransactionStatus.SUCCESS,
      })
      .groupBy('transaction.currency')
      .getRawMany();

    const transactionVolume30Days: Record<string, number> = {};
    for (const v of volumes) {
      transactionVolume30Days[v.currency] = parseFloat(v.volume) || 0;
    }

    const kycPendingCount = await this.kycRepository.count({
      where: { status: KycStatus.PENDING },
    });

    const activeRateAlertsCount = await this.rateAlertRepository.count({
      where: { isActive: true },
    });

    const systemUptime = process.uptime();

    return {
      totalUsers,
      newUsers30Days,
      totalTransactions,
      transactionVolume30Days,
      kycPendingCount,
      activeRateAlertsCount,
      systemUptime,
    };
  }

  async getAdminAuditLogs(query: AdminAuditLogsQueryDto) {
    const { actorId, action, from, to, status, page = 1, limit = 20 } = query;
    return this.auditLogsService.getPrivilegedLogs({
      actorId,
      action,
      from,
      to,
      status,
      page,
      limit,
    } as any);
  }

  async streamAuditLogsCsv(
    response: Response,
    query: { from?: string; to?: string },
  ) {
    const { from, to } = query;

    response.setHeader('Content-Type', 'text/csv');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="audit-logs.csv"',
    );

    const csvStream = csv.format({ headers: true });
    csvStream.pipe(response);

    const queryBuilder = this.auditLogRepository
      .createQueryBuilder('audit_log')
      .orderBy('audit_log.createdAt', 'ASC');

    if (from) {
      queryBuilder.andWhere('audit_log.createdAt >= :from', {
        from: new Date(from),
      });
    }
    if (to) {
      queryBuilder.andWhere('audit_log.createdAt <= :to', { to: new Date(to) });
    }

    try {
      const queryStream = await queryBuilder.stream();
      for await (const row of queryStream) {
        csvStream.write({
          createdAt: row.audit_log_createdAt
            ? new Date(row.audit_log_createdAt).toISOString()
            : '',
          actorId: row.audit_log_actorId || '',
          action: row.audit_log_action || '',
          resourceType: row.audit_log_resourceType || '',
          resourceId: row.audit_log_resourceId || '',
          ipAddress: row.audit_log_ipAddress || '',
          status: row.audit_log_status || '',
        });
      }
    } catch (err: any) {
      this.logger.error(
        `Error streaming audit logs CSV: ${err.message}`,
        err.stack,
      );
    } finally {
      csvStream.end();
    }
  }

  async getRecentBackups() {
    return this.backupManifestService.listRecentManifests(10);
  }

  /**
   * Returns the full migration history: every migration that TypeORM has
   * recorded as executed, combined with any snapshot metadata that was
   * captured before the migration was applied.
   *
   * Used by GET /admin/migrations.
   */
  async getMigrationHistory(): Promise<{
    appliedMigrations: { id: number; timestamp: string; name: string }[];
    snapshots: MigrationSnapshot[];
    summary: {
      totalApplied: number;
      totalSnapshots: number;
      pendingSnapshots: number;
      appliedSnapshots: number;
      rolledBackSnapshots: number;
    };
  }> {
    // Read from TypeORM's internal __migrations table (table name is
    // configurable but defaults to "migrations").
    let appliedMigrations: { id: number; timestamp: string; name: string }[] =
      [];
    try {
      appliedMigrations = await this.dataSource.query(
        `SELECT id, timestamp::text, name FROM migrations ORDER BY timestamp ASC`,
      );
    } catch {
      // Table may not exist if migrations have never been run — return empty.
      this.logger.warn(
        'Could not query migrations table — it may not exist yet.',
      );
    }

    const snapshots = await this.migrationSnapshotRepository.find({
      order: { takenAt: 'DESC' },
    });

    const summary = {
      totalApplied: appliedMigrations.length,
      totalSnapshots: snapshots.length,
      pendingSnapshots: snapshots.filter(
        (s) => s.status === SnapshotStatus.PENDING,
      ).length,
      appliedSnapshots: snapshots.filter(
        (s) => s.status === SnapshotStatus.APPLIED,
      ).length,
      rolledBackSnapshots: snapshots.filter(
        (s) => s.status === SnapshotStatus.ROLLED_BACK,
      ).length,
    };

    return { appliedMigrations, snapshots, summary };
  }
}
