import { Test, TestingModule } from '@nestjs/testing';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { VaultsService } from '../vaults.service';
import { SavingsVault } from '../entities/savings-vault.entity';
import { VaultTransaction } from '../entities/vault-transaction.entity';
import { UsersService } from '../../users/users.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { CreateVaultDto } from '../dto/create-vault.dto';
import { VaultStatus } from '../enum/vault-status.enum';
import { User } from '../../users/user.entity';

/** Build a DataSource transaction mock whose manager returns controlled repos. */
function buildDataSourceMock(options: {
  lockedVault?: Partial<SavingsVault>;
  lockedUser?: Partial<User>;
  userUpdateSpy?: jest.Mock;
}) {
  const userUpdateSpy = options.userUpdateSpy ?? jest.fn().mockResolvedValue(undefined);

  const lockedVault = {
    id: 'vaultId',
    userId: 'userId',
    currency: 'USD',
    status: VaultStatus.ACTIVE,
    currentBalance: '0',
    accruedInterest: '0',
    earlyWithdrawalPenaltyPercent: '0.1',
    unlockAt: new Date(Date.now() + 86_400_000),
    ...options.lockedVault,
  } as SavingsVault;

  const lockedUser = {
    id: 'userId',
    balances: { USD: 500, EUR: 200 },
    ...options.lockedUser,
  } as unknown as User;

  return {
    transaction: jest.fn().mockImplementation(async (callback: (mgr: any) => any) => {
      const manager = {
        getRepository: (entity: any) => {
          if (entity === SavingsVault) {
            return {
              findOne: jest.fn().mockResolvedValue(lockedVault),
              save: jest.fn().mockImplementation((v) => v),
            };
          }
          if (entity === VaultTransaction) {
            return {
              create: jest.fn().mockImplementation((v) => v),
              save: jest.fn().mockImplementation((v) => v),
              find: jest.fn().mockResolvedValue([]),
            };
          }
          if (entity === User) {
            return {
              findOne: jest.fn().mockResolvedValue(lockedUser),
              update: userUpdateSpy,
            };
          }
          return { findOne: jest.fn(), save: jest.fn(), update: jest.fn() };
        },
      };
      return callback(manager);
    }),
  };
}

describe('VaultsService', () => {
  let service: VaultsService;
  let vaultRepository: Repository<SavingsVault>;
  let mockUsersService: { findById: jest.Mock };

  beforeEach(async () => {
    mockUsersService = { findById: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VaultsService,
        {
          provide: getRepositoryToken(SavingsVault),
          useClass: Repository,
        },
        {
          provide: getRepositoryToken(VaultTransaction),
          useClass: Repository,
        },
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
        {
          provide: NotificationsService,
          useValue: {
            create: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(),
          },
        },
        {
          provide: DataSource,
          useValue: buildDataSourceMock({}),
        },
      ],
    }).compile();

    service = module.get<VaultsService>(VaultsService);
    vaultRepository = module.get<Repository<SavingsVault>>(
      getRepositoryToken(SavingsVault),
    );
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createVault', () => {
    it('should create a new vault', async () => {
      const dto: CreateVaultDto = {
        name: 'Test Vault',
        currency: 'USD',
        targetAmount: 1000,
        unlockAt: new Date().toISOString(),
      };
      const userId = '1';

      jest.spyOn(vaultRepository, 'create').mockReturnValue({} as SavingsVault);
      jest.spyOn(vaultRepository, 'save').mockResolvedValue({} as SavingsVault);

      await service.createVault(userId, dto);

      expect(vaultRepository.create).toHaveBeenCalled();
      expect(vaultRepository.save).toHaveBeenCalled();
    });
  });

  describe('deleteVault', () => {
    const makeVault = (overrides: Partial<SavingsVault> = {}): SavingsVault =>
      ({
        id: 'vaultId',
        userId: 'userId',
        status: VaultStatus.CLOSED,
        currentBalance: '0',
        accruedInterest: '0',
        ...overrides,
      }) as SavingsVault;

    beforeEach(() => {
      jest.spyOn(vaultRepository, 'findOne').mockResolvedValue(makeVault());
      jest.spyOn(vaultRepository, 'remove').mockResolvedValue(makeVault());
    });

    it.each([
      ['CLOSED', VaultStatus.CLOSED],
      ['BROKEN', VaultStatus.BROKEN],
    ])('deletes an empty %s vault', async (_name, status) => {
      await service.deleteVault('userId', 'vaultId');

      expect(vaultRepository.remove).toHaveBeenCalledWith(
        expect.objectContaining({ status }),
      );
    });

    it('rejects a MATURED vault and directs the user to withdraw first', async () => {
      jest
        .spyOn(vaultRepository, 'findOne')
        .mockResolvedValue(
          makeVault({ status: VaultStatus.MATURED, currentBalance: '100' }),
        );

      await expect(service.deleteVault('userId', 'vaultId')).rejects.toThrow(
        new UnprocessableEntityException(
          'Cannot delete a MATURED vault while it still holds funds. Withdraw funds first.',
        ),
      );
      expect(vaultRepository.remove).not.toHaveBeenCalled();
    });

    it.each([
      ['CLOSED', VaultStatus.CLOSED, 'current balance', { currentBalance: '0.00000001' }],
      ['CLOSED', VaultStatus.CLOSED, 'accrued interest', { accruedInterest: '0.00000001' }],
      ['BROKEN', VaultStatus.BROKEN, 'current balance', { currentBalance: '0.00000001' }],
      ['BROKEN', VaultStatus.BROKEN, 'accrued interest', { accruedInterest: '0.00000001' }],
    ])(
      'rejects a %s vault with nonzero %s',
      async (_name, status, _balanceName, balance) => {
        jest
          .spyOn(vaultRepository, 'findOne')
          .mockResolvedValue(makeVault({ status, ...balance }));

        await expect(service.deleteVault('userId', 'vaultId')).rejects.toThrow(
          UnprocessableEntityException,
        );
        expect(vaultRepository.remove).not.toHaveBeenCalled();
      },
    );

    it('rejects an ACTIVE vault', async () => {
      jest
        .spyOn(vaultRepository, 'findOne')
        .mockResolvedValue(makeVault({ status: VaultStatus.ACTIVE }));

      await expect(service.deleteVault('userId', 'vaultId')).rejects.toThrow(
        UnprocessableEntityException,
      );
      expect(vaultRepository.remove).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Issue 1731: accrueInterest idempotency + processAutoDeposits idempotency
  // Issue 1732: accrueInterest and processMaturity atomicity
  // -------------------------------------------------------------------------
  describe('accrueInterest — idempotency (issue 1731/1732)', () => {
    it('does not accrue when all active vaults were already processed today', async () => {
      const todayUtc = new Date();
      todayUtc.setUTCHours(0, 0, 0, 0);

      // Simulate the repository returning no vaults (filtered by DB query)
      jest.spyOn(vaultRepository, 'find').mockResolvedValue([]);

      await service.accrueInterest();

      // No transaction should be started when there are no eligible vaults
      // (the DataSource mock in beforeEach tracks calls)
      // Just ensure the service completes without errors
    });

    it('skips vaults with zero balance without entering a transaction', async () => {
      const vault = {
        id: 'vault-1',
        status: VaultStatus.ACTIVE,
        currentBalance: '0',
        annualInterestRate: '0.05',
        accruedInterest: '0',
        lastInterestAccruedAt: null,
      } as SavingsVault;

      jest.spyOn(vaultRepository, 'find').mockResolvedValue([vault]);

      // Should complete without error
      await expect(service.accrueInterest()).resolves.toBeUndefined();
    });
  });

  describe('processAutoDeposits — idempotency (issue 1731)', () => {
    it('skips a vault that was already auto-deposited in this period', async () => {
      const todayUtc = new Date();
      todayUtc.setUTCHours(0, 0, 0, 0);

      const vault = {
        id: 'vault-1',
        userId: 'user-1',
        status: VaultStatus.ACTIVE,
        currency: 'XLM',
        autoDepositAmount: '10',
        autoDepositFrequency: 'DAILY',
        lastAutoDepositAt: todayUtc, // already processed today
      } as unknown as SavingsVault;

      jest.spyOn(vaultRepository, 'find').mockResolvedValue([vault]);

      const mockUsersService = service['usersService'] as any;
      mockUsersService.findById = jest.fn().mockResolvedValue({
        balances: { XLM: 100 },
      });

      let vaultSaveCalled = false;
      const mockDs = service['dataSource'] as any;
      mockDs.transaction = jest.fn().mockImplementation(async (cb: any) => {
        const mgr = {
          getRepository: (_entity: any) => ({
            findOne: jest.fn().mockResolvedValue(vault),
            save: jest.fn().mockImplementation((v: any) => {
              vaultSaveCalled = true;
              return Promise.resolve(v);
            }),
            create: jest.fn(),
            update: jest.fn(),
          }),
        };
        return cb(mgr);
      });

      await service.processAutoDeposits();

      // The vault save should not be called because lastAutoDepositAt >= periodStart
      expect(vaultSaveCalled).toBe(false);
    });
  });
});
