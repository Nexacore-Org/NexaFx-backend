import {
  Injectable,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import Stripe from 'stripe';
import { ConfigService } from '@nestjs/config';
import { VirtualCard, CardStatus } from './entities/virtual-card.entity';
import { User } from '../users/user.entity';
import { KycRecord, KycStatus } from '../kyc/entities/kyc.entity';
import {
  Transaction,
  TransactionType,
  TransactionStatus,
} from '../transactions/entities/transaction.entity';
import { UsersService } from '../users/users.service';
import { UpdateCardControlsDto } from './dto/update-card-controls.dto';

@Injectable()
export class CardsService {
  private readonly logger = new Logger(CardsService.name);
  private stripeClient: Stripe | null = null;

  constructor(
    @InjectRepository(VirtualCard)
    private virtualCardRepository: Repository<VirtualCard>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(KycRecord)
    private kycRecordRepository: Repository<KycRecord>,
    @InjectRepository(Transaction)
    private transactionRepository: Repository<Transaction>,
    private configService: ConfigService,
    private usersService: UsersService,
    private dataSource: DataSource,
  ) {
    const secret = this.configService.get<string>('STRIPE_SECRET_KEY');
    if (secret) {
      this.stripeClient = new Stripe(secret, {
        apiVersion: '2025-02-24.acacia' as any,
      });
    }
  }

  /**
   * The Stripe SDK throws when constructed without a key, so the client is
   * built lazily. Keeping it out of the constructor lets the app boot on
   * deployments that do not use virtual cards, and turns a missing
   * STRIPE_SECRET_KEY into a clear 503 on the card routes instead.
   */
  private get stripe(): Stripe {
    if (!this.stripeClient) {
      throw new ServiceUnavailableException(
        'Virtual cards are not configured: STRIPE_SECRET_KEY is not set',
      );
    }
    return this.stripeClient;
  }

  private async checkUserKycApproved(userId: string): Promise<void> {
    const kycRecord = await this.kycRecordRepository.findOne({
      where: { userId, status: KycStatus.APPROVED },
    });
    if (!kycRecord) {
      throw new ForbiddenException('KYC must be approved to create a card');
    }
  }

  private async getOrCreateStripeCardholder(user: User): Promise<string> {
    if (user.stripeCardholderId) {
      return user.stripeCardholderId;
    }

    const kycRecord = await this.kycRecordRepository.findOne({
      where: { userId: user.id, status: KycStatus.APPROVED },
    });
    if (!kycRecord) {
      throw new ForbiddenException('KYC must be approved to create a card');
    }

    const dobSource = kycRecord.dateOfBirth;
    const dob =
      dobSource instanceof Date
        ? {
            day: dobSource.getDate(),
            month: dobSource.getMonth() + 1,
            year: dobSource.getFullYear(),
          }
        : (() => {
            const [year, month, day] = String(dobSource)
              .slice(0, 10)
              .split('-')
              .map(Number);
            return { day, month, year };
          })();

    const cardholder = await this.stripe.issuing.cardholders.create({
      type: 'individual',
      name: kycRecord.fullName,
      email: user.email,
      phone_number: user.phone || undefined,
      individual: {
        first_name: user.firstName || '',
        last_name: user.lastName || '',
        dob,
      },
      status: 'active',
      billing: {
        address: {
          line1: '123 Main St',
          city: 'San Francisco',
          state: 'CA',
          postal_code: '94105',
          country: 'US',
        },
      },
    });

    user.stripeCardholderId = cardholder.id;
    await this.userRepository.save(user);

    return cardholder.id;
  }

  async createCard(userId: string): Promise<VirtualCard> {
    await this.checkUserKycApproved(userId);

    const existingCard = await this.virtualCardRepository.findOne({
      where: [
        { userId, status: CardStatus.ACTIVE },
        { userId, status: CardStatus.FROZEN },
      ],
    });
    if (existingCard) {
      throw new BadRequestException('User already has an active or frozen card');
    }

    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const cardholderId = await this.getOrCreateStripeCardholder(user);

    const stripeCard = await this.stripe.issuing.cards.create({
      cardholder: cardholderId,
      currency: 'usd',
      type: 'virtual',
      status: 'active',
    });

    const card = this.virtualCardRepository.create({
      userId,
      stripeCardId: stripeCard.id,
      last4: stripeCard.last4,
      expMonth: String(stripeCard.exp_month),
      expYear: String(stripeCard.exp_year),
      brand: stripeCard.brand,
      status: CardStatus.ACTIVE,
    });

    return this.virtualCardRepository.save(card);
  }

  async getCards(userId: string): Promise<VirtualCard[]> {
    return this.virtualCardRepository.find({ where: { userId } });
  }

  async getCardById(cardId: string, userId: string): Promise<VirtualCard> {
    const card = await this.virtualCardRepository.findOne({
      where: { id: cardId, userId },
    });
    if (!card) {
      throw new NotFoundException('Card not found');
    }
    return card;
  }

  async revealCard(
    cardId: string,
    userId: string,
  ): Promise<{ ephemeralKey: string }> {
    const card = await this.getCardById(cardId, userId);

    const ephemeralKey = await this.stripe.ephemeralKeys.create(
      { issuing_card: card.stripeCardId },
      { apiVersion: '2025-02-24.acacia' as any },
    );

    return { ephemeralKey: ephemeralKey.secret || '' };
  }

  async freezeCard(cardId: string, userId: string): Promise<VirtualCard> {
    const card = await this.getCardById(cardId, userId);
    if (card.status !== CardStatus.ACTIVE) {
      throw new BadRequestException(`Cannot freeze card in ${card.status} state`);
    }

    await this.stripe.issuing.cards.update(card.stripeCardId, {
      status: 'inactive',
    });

    card.status = CardStatus.FROZEN;
    return this.virtualCardRepository.save(card);
  }

  async unfreezeCard(cardId: string, userId: string): Promise<VirtualCard> {
    const card = await this.getCardById(cardId, userId);
    if (card.status !== CardStatus.FROZEN) {
      throw new BadRequestException(`Cannot unfreeze card in ${card.status} state`);
    }

    await this.stripe.issuing.cards.update(card.stripeCardId, {
      status: 'active',
    });

    card.status = CardStatus.ACTIVE;
    return this.virtualCardRepository.save(card);
  }

  async cancelCard(cardId: string, userId: string): Promise<void> {
    const card = await this.getCardById(cardId, userId);
    if (card.status === CardStatus.CANCELLED) {
      throw new BadRequestException('Card is already cancelled');
    }

    await this.stripe.issuing.cards.update(card.stripeCardId, {
      status: 'canceled',
    });

    card.status = CardStatus.CANCELLED;
    await this.virtualCardRepository.save(card);
  }

  async updateCardControls(
    cardId: string,
    userId: string,
    dto: UpdateCardControlsDto,
  ): Promise<VirtualCard> {
    const card = await this.getCardById(cardId, userId);

    const updateData: any = {};
    if (dto.spendLimit !== undefined) {
      const spendLimit = Number(dto.spendLimit);
      if (!Number.isFinite(spendLimit) || spendLimit <= 0) {
        throw new BadRequestException('spendLimit must be a positive decimal value');
      }
      updateData.spending_controls = {
        spending_limits: [
          {
            amount: Math.round(spendLimit * 100),
            currency: 'usd',
            interval: 'all_time',
          },
        ],
      };
    }

    if (dto.blockedMccs !== undefined) {
      updateData.spending_controls = {
        ...updateData.spending_controls,
        blocked_merchant_categories: dto.blockedMccs,
      };
    }

    if (Object.keys(updateData).length > 0) {
      await this.stripe.issuing.cards.update(card.stripeCardId, updateData);
    }

    if (dto.spendLimit !== undefined) {
      card.spendLimit = dto.spendLimit;
    }
    if (dto.blockedMccs !== undefined) {
      card.blockedMccs = dto.blockedMccs;
    }

    return this.virtualCardRepository.save(card);
  }

  async getCardTransactions(
    cardId: string,
    userId: string,
  ): Promise<Transaction[]> {
    const card = await this.getCardById(cardId, userId);
    return this.transactionRepository
      .createQueryBuilder('transaction')
      .where('transaction.userId = :userId', { userId })
      .andWhere('transaction.metadata @> :metadata', {
        metadata: JSON.stringify({ cardId: card.id }),
      })
      .orderBy('transaction.createdAt', 'DESC')
      .getMany();
  }

  async handleStripeWebhook(body: Buffer, signature: string): Promise<void> {
    const webhookSecret = this.configService.get<string>(
      'STRIPE_CARDS_WEBHOOK_SECRET',
    );
    if (!webhookSecret) {
      throw new BadRequestException('Webhook secret not configured');
    }

    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        body,
        signature,
        webhookSecret,
      );
    } catch (err) {
      throw new BadRequestException('Invalid webhook signature');
    }

    switch (event.type) {
      case 'issuing_authorization.request': {
        const authorization = event.data.object;
        await this.handleAuthorizationRequest(authorization);
        break;
      }
      case 'issuing_transaction.created': {
        const transaction = event.data.object;
        await this.handleTransactionCreated(transaction);
        break;
      }
      default:
        console.log(`Unhandled event type ${event.type}`);
    }
  }

  private async handleAuthorizationRequest(
    authorization: Stripe.Issuing.Authorization,
  ): Promise<void> {
    const stripeCardId =
      typeof authorization.card === 'string'
        ? authorization.card
        : authorization.card.id;
    const card = await this.virtualCardRepository.findOne({
      where: { stripeCardId },
    });
    if (!card) {
      await this.stripe.issuing.authorizations.decline(authorization.id);
      return;
    }

    if (card.status !== CardStatus.ACTIVE) {
      await this.stripe.issuing.authorizations.decline(authorization.id);
      return;
    }

    const user = await this.userRepository.findOne({
      where: { id: card.userId },
    });
    if (!user) {
      await this.stripe.issuing.authorizations.decline(authorization.id);
      return;
    }

    const pendingAmount =
      (authorization as any).pending_request?.amount ?? authorization.amount ?? 0;
    const pendingCurrency = (
      (authorization as any).pending_request?.currency ??
      (authorization as any).currency ??
      'usd'
    ).toUpperCase();
    const authorizationAmount = Math.abs(Number(pendingAmount)) / 100;
    const balance = parseFloat(
      (user.balances?.[pendingCurrency] ?? 0).toString(),
    );

    if (!Number.isFinite(authorizationAmount) || balance < authorizationAmount) {
      await this.stripe.issuing.authorizations.decline(authorization.id);
      return;
    }

    await this.stripe.issuing.authorizations.approve(authorization.id);
  }

  private async handleTransactionCreated(
    stripeTransaction: Stripe.Issuing.Transaction,
  ): Promise<void> {
    const stripeCardId =
      typeof stripeTransaction.card === 'string'
        ? stripeTransaction.card
        : stripeTransaction.card.id;
    const card = await this.virtualCardRepository.findOne({
      where: { stripeCardId },
    });
    if (!card) {
      return;
    }

    const amount = Number(stripeTransaction.amount) / 100; // negative=capture debit, positive=refund credit
    const currency = (stripeTransaction.currency || 'usd').toUpperCase();

    await this.dataSource.transaction(async (manager) => {
      const existing = await manager
        .createQueryBuilder(Transaction, 'transaction')
        .where('transaction.userId = :userId', { userId: card.userId })
        .andWhere(`transaction.metadata ->> 'stripeTransactionId' = :stripeTransactionId`, {
          stripeTransactionId: stripeTransaction.id,
        })
        .getOne();
      if (existing) {
        return;
      }

      const user = await manager.findOne(User, {
        where: { id: card.userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) {
        this.logger.warn(`Card webhook user not found for card ${card.id}`);
        return;
      }

      const balances = { ...(user.balances || {}) };
      const currentBalance = parseFloat((balances[currency] ?? 0).toString());
      const nextBalance = currentBalance + amount; // amount signed: negative debits, positive credits
      if (amount < 0 && nextBalance < 0) {
        // Do not throw (would cause webhook retries). Log and ack.
        this.logger.warn(
          `Insufficient balance for card capture ${stripeTransaction.id}; skipping debit`,
        );
        return;
      }

      balances[currency] = nextBalance;
      user.balances = balances as any;
      await manager.save(User, user);

      const tx = manager.create(Transaction, {
        userId: card.userId,
        type: amount < 0 ? TransactionType.WITHDRAW : TransactionType.DEPOSIT,
        amount: Math.abs(amount).toString(),
        currency,
        status: TransactionStatus.SUCCESS,
        stripeTransactionId: stripeTransaction.id,
        metadata: { stripeTransactionId: stripeTransaction.id, cardId: card.id },
      } as Partial<Transaction>);
      await manager.save(Transaction, tx);
    });
  }
}
