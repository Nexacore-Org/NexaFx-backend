import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Request,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import { Audit } from '../../common/decorators/audit.decorator';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiBody,
  ApiParam,
} from '@nestjs/swagger';

import { TransactionsService } from '../services/transaction.service';
import {
  CreateDepositDto,
  CreateWithdrawalDto,
  CreateSwapDto,
  TransactionQueryDto,
  UpdateNoteDto,
  UpdateTagsDto,
  TagUsageDto,
} from '../dtos/transaction.dto';
import {
  TransactionResponseDto,
  TransactionListResponseDto,
  SwapResponseDto,
  DepositResponseDto,
} from '../dtos/transaction-response.dto';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { KycGuard } from '../../common/guards/kyc.guard';
import { UserRole } from '../../users/user.entity';
import { TransactionLimitService } from '../services/transaction-limit.service';

@ApiTags('Transactions')
@ApiBearerAuth('access-token')
@Controller('transactions')
export class TransactionsController {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly transactionLimitService: TransactionLimitService,
  ) {}

  @Post('deposit')
  @UseGuards(KycGuard)
  @ApiOperation({ summary: 'Initiate a deposit transaction' })
  @ApiBody({ type: CreateDepositDto })
  @ApiResponse({
    status: 201,
    description: 'Deposit transaction created successfully',
    type: DepositResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid request body or unsupported currency',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  @ApiResponse({
    status: 500,
    description: 'Failed to create deposit payment instructions',
  })
  @Audit('transaction.created')
  async createDeposit(
    @Request() req,
    @Body() createDepositDto: CreateDepositDto,
  ): Promise<DepositResponseDto> {
    return this.transactionsService.createDeposit(
      req.user.userId,
      createDepositDto,
      req.ip,
      req.headers['user-agent'],
    );
  }

  @Post('withdraw')
  @UseGuards(KycGuard)
  @ApiOperation({ summary: 'Initiate a withdrawal transaction' })
  @ApiBody({ type: CreateWithdrawalDto })
  @ApiResponse({
    status: 201,
    description: 'Withdrawal transaction created successfully',
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid request body, unsupported currency, or insufficient balance',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  @ApiResponse({ status: 500, description: 'Blockchain transaction failed' })
  @Audit('transaction.created')
  async createWithdrawal(
    @Request() req,
    @Body() createWithdrawalDto: CreateWithdrawalDto,
  ): Promise<TransactionResponseDto> {
    return this.transactionsService.createWithdrawal(
      req.user.userId,
      createWithdrawalDto,
      req.ip,
      req.headers['user-agent'],
    );
  }

  @Post('swap')
  @UseGuards(KycGuard)
  @ApiOperation({ summary: 'Initiate a currency swap transaction' })
  @ApiBody({ type: CreateSwapDto })
  @ApiResponse({
    status: 201,
    description: 'Swap transaction created successfully',
    type: SwapResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid request body, unsupported currency, or insufficient balance',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  @ApiResponse({ status: 500, description: 'Blockchain transaction failed' })
  @Audit('transaction.created')
  async createSwap(
    @Request() req,
    @Body() createSwapDto: CreateSwapDto,
  ): Promise<SwapResponseDto> {
    return this.transactionsService.createSwap(
      req.user.userId,
      createSwapDto,
      req.ip,
      req.headers['user-agent'],
    ) as unknown as SwapResponseDto;
  }

  @Get('swap/preview')
  @ApiOperation({ summary: 'Preview a currency swap transaction' })
  @ApiResponse({
    status: 200,
    description: 'Available swap paths and amounts',
  })
  async getSwapPreview(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('amount') amount: number,
    @Query('mode') mode: 'strict-send' | 'strict-receive' = 'strict-send',
  ) {
    return this.transactionsService.getSwapPreview(
      from,
      to,
      typeof amount === 'string' ? Number(amount) : amount,
      mode,
    );
  }

  @Post(':id/verify')
  @ApiOperation({ summary: 'Manually verify a pending transaction' })
  @ApiParam({
    name: 'id',
    description: 'Transaction UUID',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  @ApiResponse({
    status: 201,
    description: 'Transaction verified successfully',
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Transaction has no blockchain hash',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  @ApiResponse({ status: 500, description: 'Blockchain verification failed' })
  async verifyTransaction(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Request() req,
  ): Promise<TransactionResponseDto> {
    // Argument order matters: the service signature is
    // (transactionId, requestingUserId, requestingUserRole, adminId).
    // req.user.id does not exist on the validated JWT user, so passing it as
    // the role left requestingUserRole undefined and skipped the status guard.
    return this.transactionsService.verifyTransaction(
      id,
      req.user.userId,
      req.user.role,
      req.user.userId,
    );
  }

  @Get('tags')
  @ApiOperation({
    summary:
      'Get all unique tags used by the authenticated user with usage count',
  })
  @ApiResponse({
    status: 200,
    description: 'List of tags and their usage counts',
    type: [TagUsageDto],
  })
  async getUserTags(@Request() req): Promise<TagUsageDto[]> {
    return this.transactionsService.getUserTags(req.user.userId);
  }

  @Get()
  @ApiOperation({ summary: 'Get all transactions for the authenticated user' })
  @ApiResponse({
    status: 200,
    description: 'Paginated list of user transactions',
    type: TransactionListResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Bad Request' })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  async findAll(
    @Request() req,
    @Query() query: TransactionQueryDto,
  ): Promise<TransactionListResponseDto> {
    return this.transactionsService.findAllByUser(req.user.userId, query);
  }

  @Get('pending')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Get all pending transactions (Admin only)' })
  @ApiResponse({
    status: 200,
    description: 'List of all pending transactions',
    type: [TransactionResponseDto],
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  @ApiResponse({ status: 403, description: 'Forbidden - Admin role required' })
  async getPendingTransactions(): Promise<TransactionResponseDto[]> {
    return this.transactionsService.getPendingTransactions();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single transaction by ID' })
  @ApiParam({
    name: 'id',
    description: 'Transaction UUID',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  @ApiResponse({
    status: 200,
    description: 'Transaction details retrieved successfully',
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  async findOne(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Request() req,
  ): Promise<TransactionResponseDto> {
    return this.transactionsService.findOne(id, req.user.userId);
  }

  @Patch(':id/note')
  @ApiOperation({
    summary: 'Add or update a private note on a transaction (owner only)',
  })
  @ApiParam({ name: 'id', description: 'Transaction UUID' })
  @ApiBody({ type: UpdateNoteDto })
  @ApiResponse({
    status: 200,
    description: 'Note updated',
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - not the transaction owner',
  })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  async updateNote(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() body: UpdateNoteDto,
    @Request() req,
  ): Promise<TransactionResponseDto> {
    return this.transactionsService.updateNote(
      id,
      req.user.userId,
      body.note ?? null,
    );
  }

  @Delete(':id/note')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Clear the private note on a transaction (owner only)',
  })
  @ApiParam({ name: 'id', description: 'Transaction UUID' })
  @ApiResponse({
    status: 200,
    description: 'Note cleared',
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - not the transaction owner',
  })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  async deleteNote(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Request() req,
  ): Promise<TransactionResponseDto> {
    return this.transactionsService.updateNote(id, req.user.userId, null);
  }

  @Patch(':id/tags')
  @ApiOperation({
    summary: 'Replace the tag list on a transaction (owner only)',
  })
  @ApiParam({ name: 'id', description: 'Transaction UUID' })
  @ApiBody({ type: UpdateTagsDto })
  @ApiResponse({
    status: 200,
    description: 'Tags updated',
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'More than 10 tags or a tag exceeds 30 chars',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - not the transaction owner',
  })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  async updateTags(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() body: UpdateTagsDto,
    @Request() req,
  ): Promise<TransactionResponseDto> {
    return this.transactionsService.updateTags(id, req.user.userId, body.tags);
  }

  @Patch(':id/cancel')
  @ApiOperation({ summary: 'Cancel a PENDING transaction' })
  @ApiParam({
    name: 'id',
    description: 'Transaction UUID',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  @ApiResponse({
    status: 200,
    description: 'Transaction cancelled successfully',
    type: TransactionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Transaction is not in PENDING status',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or missing JWT token',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - Transaction does not belong to the user',
  })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  @Audit('transaction.cancelled')
  async cancelTransaction(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Request() req,
  ): Promise<TransactionResponseDto> {
    return this.transactionsService.cancelTransaction(id, req.user.userId);
  }

  @Get('limits/me')
  @ApiOperation({ summary: 'Get current user KYC tier and transaction limits' })
  @ApiResponse({
    status: 200,
    description: 'Returns user KYC tier and remaining limits',
    schema: {
      type: 'object',
      properties: {
        tier: { type: 'string' },
        limits: {
          type: 'object',
          properties: {
            dailyLimitUsd: { type: 'number' },
            monthlyLimitUsd: { type: 'number' },
            singleTxLimitUsd: { type: 'number' },
          },
        },
        usage: {
          type: 'object',
          properties: {
            todayUsd: { type: 'number' },
            monthUsd: { type: 'number' },
          },
        },
        remaining: {
          type: 'object',
          properties: {
            dailyUsd: { type: 'number' },
            monthlyUsd: { type: 'number' },
          },
        },
      },
    },
  })
  async getMyLimits(@Request() req) {
    return this.transactionLimitService.getUserLimitStatus(req.user.userId);
  }
}
