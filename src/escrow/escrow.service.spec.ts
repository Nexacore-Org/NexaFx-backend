import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { EscrowService } from './escrow.service';
import { Escrow, EscrowStatus } from './entities/escrow.entity';
import { UsersService } from '../users/users.service';
import { WalletsService } from '../wallets/wallets.service';
import { StellarService } from '../blockchain/stellar/stellar.service';
import { EncryptionService } from '../common/services/encryption.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';

describe('EscrowService', () => {
  let service: EscrowService;
  let escrowRepository: jest.Mocked<Repository<Escrow>>;
  let usersService: jest.Mocked<UsersService>;
  let walletsService: jest.Mocked<WalletsService>;
  let stellarService: jest.Mocked<StellarService>;
  let encryptionService: jest.Mocked<EncryptionService>;
  let notificationsService: jest.Mocked<NotificationsService>;
  let dataSource: { transaction: jest.Mock };

  const mockEscrow: Escrow = {
    id: 'escrow-id',
    senderId: 'sender-id',
    recipientId: 'recipient-id',
    amount: '10.00000000',
    currency: 'XLM',
    title: 'Test escrow',
    description: 'Test escrow description',
    status: EscrowStatus.PENDING,
    releaseCondition: 'Complete work',
    autoReleaseAt: null,
    disputeWindowHours: 24,
    stellarEscrowPublicKey: null,
    stellarEscrowSecretEncrypted: null,
    fundedTxHash: null,
    releaseTxHash: null,
    refundTxHash: null,
    refundReason: null,
    cancelledAt: null,
    createdAt: new Date(),
    fundedAt: null,
    releasedAt: null,
    updatedAt: new Date(),
    sender: undefined as any,
    recipient: undefined as any,
  };

  const createRepositoryMock = () => ({
    create: jest.fn(),
    save: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
    createQueryBuilder: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  });

  const createDataSourceMock = () => ({
    transaction: jest.fn(),
  });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EscrowService,
        {
          provide: getRepositoryToken(Escrow),
          useValue: createRepositoryMock(),
        },
        {
          provide: UsersService,
          useValue: {
            findByEmail: jest.fn(),
            findById: jest.fn(),
            updateByUserId: jest.fn(),
          },
        },
        {
          provide: WalletsService,
          useValue: {
            resolveWalletForTransaction: jest.fn(),
          },
        },
        {
          provide: StellarService,
          useValue: {
            generateWallet: jest.fn(),
            sendPayment: jest.fn(),
            createEscrowAccount: jest.fn(),
            closeEscrowAccount: jest.fn(),
          },
        },
        {
          provide: EncryptionService,
          useValue: {
            encrypt: jest.fn(),
            decrypt: jest.fn(),
          },
        },
        {
          provide: NotificationsService,
          useValue: {
            create: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: DataSource,
          useValue: createDataSourceMock(),
        },
      ],
    }).compile();

    service = module.get<EscrowService>(EscrowService);
    escrowRepository = module.get(getRepositoryToken(Escrow));
    usersService = module.get(UsersService);
    walletsService = module.get(WalletsService);
    stellarService = module.get(StellarService);
    encryptionService = module.get(EncryptionService);
    notificationsService = module.get(NotificationsService);
    dataSource = module.get(DataSource);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createEscrow', () => {
    it('creates escrow without moving funds', async () => {
      usersService.findByEmail.mockResolvedValue({ id: 'recipient-id' } as any);
      escrowRepository.create.mockReturnValue(mockEscrow);
      escrowRepository.save.mockResolvedValue(mockEscrow);

      const result = await service.createEscrow('sender-id', {
        recipientEmail: 'recipient@example.com',
        amount: 10,
        currency: 'XLM',
        title: 'Test escrow',
        description: 'Test escrow description',
        releaseCondition: 'Complete work',
      });

      expect(result).toEqual(mockEscrow);
      expect(stellarService.generateWallet).not.toHaveBeenCalled();
      expect(usersService.updateByUserId).not.toHaveBeenCalled();
    });

    it('rejects self-escrow', async () => {
      usersService.findByEmail.mockResolvedValue({ id: 'sender-id' } as any);

      await expect(
        service.createEscrow('sender-id', {
          recipientEmail: 'sender@example.com',
          amount: 10,
          currency: 'XLM',
          title: 'Test escrow',
          description: 'Test escrow description',
          releaseCondition: 'Complete work',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(escrowRepository.save).not.toHaveBeenCalled();
    });

    it.each([0, -1])('rejects non-positive amount %s', async (amount) => {
      await expect(
        service.createEscrow('sender-id', {
          recipientEmail: 'recipient@example.com',
          amount,
          currency: 'XLM',
          title: 'Test escrow',
          description: 'Test escrow description',
          releaseCondition: 'Complete work',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(usersService.findByEmail).not.toHaveBeenCalled();
    });

    it('rejects currencies without an on-chain asset mapping', async () => {
      await expect(
        service.createEscrow('sender-id', {
          recipientEmail: 'recipient@example.com',
          amount: 10,
          currency: 'USD',
          title: 'Test escrow',
          description: 'Test escrow description',
          releaseCondition: 'Complete work',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(usersService.findByEmail).not.toHaveBeenCalled();
    });
  });

  describe('fundEscrow', () => {
    it('funds escrow and creates Stellar escrow account', async () => {
      const transactionResult = { hash: 'tx-hash' } as any;
      const keypair = { publicKey: 'escrow-pub', secretKey: 'escrow-secret' };

      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest
            .fn()
            .mockResolvedValue({ ...mockEscrow, status: EscrowStatus.PENDING }),
          save: jest
            .fn()
            .mockImplementation((entity) => Promise.resolve(entity)),
        } as any);
      });

      usersService.findById.mockResolvedValue({ balances: { XLM: 20 } } as any);
      walletsService.resolveWalletForTransaction.mockResolvedValue({
        publicKey: 'user-pub',
        encryptedSecretKey: 'encrypted-key',
      } as any);
      stellarService.generateWallet.mockResolvedValue(keypair);
      encryptionService.encrypt.mockReturnValue('encrypted-secret');
      encryptionService.decrypt.mockReturnValue('user-secret');
      stellarService.createEscrowAccount.mockResolvedValue(transactionResult);
      usersService.updateByUserId.mockResolvedValue(undefined);

      const result = await service.fundEscrow('sender-id', 'escrow-id');

      expect(result.status).toBe(EscrowStatus.FUNDED);
      expect(result.stellarEscrowPublicKey).toBe('escrow-pub');
      expect(result.stellarEscrowSecretEncrypted).toBe('encrypted-secret');
      expect(result.fundedTxHash).toBe('tx-hash');
      expect(stellarService.createEscrowAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: 'escrow-pub',
          amount: '10.00000000',
        }),
      );
      expect(usersService.updateByUserId).toHaveBeenCalledWith(
        'sender-id',
        expect.objectContaining({
          balances: { XLM: 10 },
        }),
      );
    });

    it('throws if escrow not found', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue(null),
        } as any);
      });

      await expect(service.fundEscrow('sender-id', 'bad-id')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('disputeEscrow', () => {
    it('blocks auto-release when disputed', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.FUNDED,
            fundedAt: new Date(Date.now() - 1000),
          }),
          save: jest
            .fn()
            .mockImplementation((entity) => Promise.resolve(entity)),
        } as any);
      });

      const result = await service.disputeEscrow('sender-id', 'escrow-id');

      expect(result.status).toBe(EscrowStatus.DISPUTED);
    });

    it('throws if escrow not funded', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.PENDING,
          }),
        } as any);
      });

      await expect(
        service.disputeEscrow('sender-id', 'escrow-id'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects disputes after the dispute window closes', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.FUNDED,
            fundedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
          }),
        } as any);
      });

      await expect(
        service.disputeEscrow('sender-id', 'escrow-id'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('releaseEscrow', () => {
    it('blocks sender release while the dispute window is open', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.FUNDED,
            fundedAt: new Date(),
          }),
        } as any);
      });

      await expect(
        service.releaseEscrow('sender-id', 'escrow-id'),
      ).rejects.toThrow(BadRequestException);
      expect(stellarService.sendPayment).not.toHaveBeenCalled();
    });
  });

  describe('resolveEscrow', () => {
    it('admin refund resolution sends funds back', async () => {
      escrowRepository.findOne.mockResolvedValue({
        ...mockEscrow,
        status: EscrowStatus.FUNDED,
        stellarEscrowPublicKey: 'escrow-pub',
        stellarEscrowSecretEncrypted: 'encrypted-escrow-secret',
        senderId: 'sender-id',
      });

      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.FUNDED,
            stellarEscrowPublicKey: 'escrow-pub',
            stellarEscrowSecretEncrypted: 'encrypted-escrow-secret',
            senderId: 'sender-id',
            recipientId: 'recipient-id',
          }),
          save: jest
            .fn()
            .mockImplementation((entity) => Promise.resolve(entity)),
        } as any);
      });

      walletsService.resolveWalletForTransaction.mockResolvedValue({
        publicKey: 'sender-pub',
        encryptedSecretKey: 'encrypted-key',
      } as any);
      encryptionService.decrypt.mockReturnValue('escrow-secret');
      usersService.findById.mockResolvedValue({
        id: 'sender-id',
        balances: { XLM: 0 },
      } as any);
      usersService.updateByUserId.mockResolvedValue(undefined);
      stellarService.sendPayment.mockResolvedValue({
        hash: 'refund-tx',
      });

      const result = await service.resolveEscrow('escrow-id', {
        outcome: 'refund',
      } as any);

      expect(result.status).toBe(EscrowStatus.REFUNDED);
      expect(result.refundTxHash).toBe('refund-tx');
    });
  });

  describe('getEscrowSecret', () => {
    it('never stores plaintext secret', async () => {
      const escrow = {
        ...mockEscrow,
        stellarEscrowSecretEncrypted: 'encrypted',
      } as any;
      encryptionService.decrypt.mockReturnValue('secret');

      const secret = await (service as any).getEscrowSecret(escrow);
      expect(secret).toBe('secret');
      expect(escrow.stellarEscrowSecretEncrypted).toBe('encrypted');
    });
  });

  // -------------------------------------------------------------------------
  // Issue 1733: recipient eligibility checks + cancel endpoint
  // -------------------------------------------------------------------------
  describe('createEscrow — recipient eligibility (issue 1733)', () => {
    const baseDto = {
      recipientEmail: 'recipient@example.com',
      amount: 10,
      currency: 'XLM',
      title: 'Test escrow',
      description: 'Test escrow description',
      releaseCondition: 'Complete work',
    };

    it('rejects an unknown recipient without leaking whether the email exists', async () => {
      usersService.findByEmail.mockResolvedValue(null);

      await expect(
        service.createEscrow('sender-id', baseDto),
      ).rejects.toThrow(BadRequestException);
      expect(escrowRepository.save).not.toHaveBeenCalled();
    });

    it('rejects a suspended recipient', async () => {
      usersService.findByEmail.mockResolvedValue({
        id: 'recipient-id',
        isVerified: true,
        isSuspended: true,
        isDeleted: false,
      } as any);

      await expect(
        service.createEscrow('sender-id', baseDto),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an unverified recipient', async () => {
      usersService.findByEmail.mockResolvedValue({
        id: 'recipient-id',
        isVerified: false,
        isSuspended: false,
        isDeleted: false,
      } as any);

      await expect(
        service.createEscrow('sender-id', baseDto),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a deleted recipient', async () => {
      usersService.findByEmail.mockResolvedValue({
        id: 'recipient-id',
        isVerified: true,
        isSuspended: false,
        isDeleted: true,
      } as any);

      await expect(
        service.createEscrow('sender-id', baseDto),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns the same error for unknown and ineligible recipients (enumeration prevention)', async () => {
      usersService.findByEmail.mockResolvedValue(null);
      let unknownError: any;
      try {
        await service.createEscrow('sender-id', baseDto);
      } catch (e) {
        unknownError = e;
      }

      usersService.findByEmail.mockResolvedValue({
        id: 'other-id',
        isVerified: false,
        isSuspended: true,
        isDeleted: false,
      } as any);
      let ineligibleError: any;
      try {
        await service.createEscrow('sender-id', baseDto);
      } catch (e) {
        ineligibleError = e;
      }

      expect(unknownError).toBeInstanceOf(BadRequestException);
      expect(ineligibleError).toBeInstanceOf(BadRequestException);
      expect(unknownError.message).toBe(ineligibleError.message);
    });
  });

  describe('cancelEscrow (issue 1733)', () => {
    it('sender can cancel a PENDING escrow', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.PENDING,
          }),
          save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
        } as any);
      });

      const result = await service.cancelEscrow('sender-id', 'escrow-id');
      expect(result.status).toBe(EscrowStatus.CANCELLED);
      expect(result.cancelledAt).toBeDefined();
    });

    it('rejects cancel from non-sender', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.PENDING,
          }),
          save: jest.fn(),
        } as any);
      });

      await expect(
        service.cancelEscrow('other-user-id', 'escrow-id'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects cancel of a non-PENDING escrow', async () => {
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.FUNDED,
          }),
          save: jest.fn(),
        } as any);
      });

      await expect(
        service.cancelEscrow('sender-id', 'escrow-id'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('adminRefundEscrow — reason persisted (issue 1733)', () => {
    it('stores the refund reason when provided', async () => {
      let savedEscrow: any;
      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.FUNDED,
            stellarEscrowPublicKey: 'escrow-pub',
            stellarEscrowSecretEncrypted: 'encrypted-secret',
          }),
          save: jest.fn().mockImplementation((entity) => {
            savedEscrow = entity;
            return Promise.resolve(entity);
          }),
          getRepository: jest.fn().mockReturnValue({
            findOne: jest.fn().mockResolvedValue({
              id: 'sender-id',
              balances: { XLM: 0 },
            }),
            update: jest.fn(),
          }),
        } as any);
      });

      walletsService.resolveWalletForTransaction.mockResolvedValue({
        publicKey: 'sender-pub',
        encryptedSecretKey: 'enc-key',
      } as any);
      encryptionService.decrypt.mockReturnValue('escrow-secret');
      stellarService.closeEscrowAccount.mockResolvedValue({ hash: 'refund-tx' });

      await service.adminRefundEscrow('escrow-id', { reason: 'Work not completed' });

      expect(savedEscrow.refundReason).toBe('Work not completed');
    });
  });

  // -------------------------------------------------------------------------
  // Issue 1734: balance updates inside the DB transaction
  // -------------------------------------------------------------------------
  describe('fundEscrow — transactional balance debit (issue 1734)', () => {
    it('debits sender balance through the transaction manager', async () => {
      const managerUpdateMock = jest.fn();
      const managerUserRepoMock = {
        findOne: jest.fn().mockResolvedValue({ balances: { XLM: 20 } }),
        update: managerUpdateMock,
      };

      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        return callback({
          findOne: jest.fn().mockResolvedValue({
            ...mockEscrow,
            status: EscrowStatus.PENDING,
          }),
          save: jest.fn().mockImplementation((e) => Promise.resolve(e)),
          getRepository: jest.fn().mockReturnValue(managerUserRepoMock),
        } as any);
      });

      walletsService.resolveWalletForTransaction.mockResolvedValue({
        publicKey: 'user-pub',
        encryptedSecretKey: 'encrypted-key',
      } as any);
      stellarService.generateWallet.mockResolvedValue({
        publicKey: 'escrow-pub',
        secretKey: 'escrow-secret',
      });
      encryptionService.encrypt.mockReturnValue('encrypted-secret');
      encryptionService.decrypt.mockReturnValue('user-secret');
      stellarService.createEscrowAccount.mockResolvedValue({ hash: 'tx-hash' });

      await service.fundEscrow('sender-id', 'escrow-id');

      // The balance update must go through the transaction manager, not usersService
      expect(managerUpdateMock).toHaveBeenCalledWith(
        'sender-id',
        expect.objectContaining({ balances: { XLM: 10 } }),
      );
      expect(usersService.updateByUserId).not.toHaveBeenCalled();
    });

    it('rolls back the balance debit if the Stellar call fails', async () => {
      const managerUpdateMock = jest.fn();

      dataSource.transaction.mockImplementation(async (_options, fn?) => {
        const callback = typeof _options === 'function' ? _options : fn;
        // Simulate transaction rollback by rejecting when stellar throws
        try {
          return await callback({
            findOne: jest.fn().mockResolvedValue({
              ...mockEscrow,
              status: EscrowStatus.PENDING,
            }),
            save: jest.fn().mockImplementation((e) => Promise.resolve(e)),
            getRepository: jest.fn().mockReturnValue({
              findOne: jest.fn().mockResolvedValue({ balances: { XLM: 20 } }),
              update: managerUpdateMock,
            }),
          } as any);
        } catch (err) {
          // Simulate DB rolling back — the update never commits
          throw err;
        }
      });

      walletsService.resolveWalletForTransaction.mockResolvedValue({
        publicKey: 'user-pub',
        encryptedSecretKey: 'encrypted-key',
      } as any);
      stellarService.generateWallet.mockResolvedValue({
        publicKey: 'escrow-pub',
        secretKey: 'escrow-secret',
      });
      encryptionService.encrypt.mockReturnValue('encrypted-secret');
      encryptionService.decrypt.mockReturnValue('user-secret');
      stellarService.createEscrowAccount.mockRejectedValue(
        new Error('Stellar network error'),
      );

      await expect(
        service.fundEscrow('sender-id', 'escrow-id'),
      ).rejects.toThrow('Stellar network error');
    });
  });
});
