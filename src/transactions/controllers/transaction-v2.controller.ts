import {
  Controller,
  Post,
  Get,
  Body,
  Request,
  Logger,
  HttpCode,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiHeader,
} from '@nestjs/swagger';
import { TransactionsService } from '../services/transaction.service';
import { FeeEstimatorService } from '../services/fee-estimator.service';
import {
  FeeEstimateResult,
  ConversionEstimateResult,
  BatchEstimateResult,
} from '../services/fee-estimator.service';
import {
  EstimateTransactionDto,
  EstimateConversionDto,
  BatchEstimateDto,
} from '../dtos/fee-estimate.dto';
import {
  TransactionConfidenceService,
  UserCompletionStats,
} from '../services/transaction-confidence.service';
import { CreateDepositDto } from '../dtos/transaction.dto';
import { KycGuard } from '../../common/guards/kyc.guard';
import {
  DepositResponseDto,
  TransactionResponseDto,
} from '../dtos/transaction-response.dto';

@ApiTags('Transactions-v2')
@ApiBearerAuth('access-token')
@Controller({ path: 'transactions', version: '2' })
export class TransactionV2Controller {
  private readonly logger = new Logger(TransactionV2Controller.name);

  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly feeEstimatorService: FeeEstimatorService,
    private readonly confidenceService: TransactionConfidenceService,
  ) {}

  @Post()
  @UseGuards(KycGuard)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      'Required idempotency key (max 128 chars, alphanumeric/hyphens/underscores)',
    example: 'txn_1234567890abcdef',
  })
  @ApiOperation({
    summary: 'Create a transaction (v2 - requires Idempotency-Key)',
  })
  @ApiResponse({
    status: 201,
    description: 'Transaction created successfully',
    type: DepositResponseDto,
  })
  @ApiResponse({
    status: 422,
    description: 'Idempotency-Key header is required',
  })
  @ApiResponse({ status: 400, description: 'Invalid Idempotency-Key format' })
  async createTransaction(
    @Request() req,
    @Body() createDepositDto: CreateDepositDto,
  ): Promise<DepositResponseDto> {
    const transaction = await this.transactionsService.createDeposit(
      req.user.userId,
      createDepositDto,
      req.ip,
      req.headers['user-agent'],
    );

    try {
      const confidence = await this.confidenceService.score(transaction);
      await this.transactionsService.updateConfidenceScore(transaction.id, {
        confidenceScore: confidence.score,
        expectedCompletionSeconds: confidence.expectedCompletionSeconds,
        confidenceLabel: confidence.label,
      });

      return {
        ...transaction,
        confidenceScore: confidence.score,
        expectedCompletionSeconds: confidence.expectedCompletionSeconds,
        expectedCompletionLabel: confidence.expectedCompletionLabel,
        confidenceLabel: confidence.label,
      };
    } catch (error) {
      this.logger.warn(
        `Failed to compute confidence score for transaction ${transaction.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return transaction;
    }
  }

  @Post('estimate')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Estimate transaction fees',
    description:
      'Returns a full fee breakdown for a transaction without executing it. ' +
      'Estimate is valid for 30 seconds.',
  })
  @ApiResponse({
    status: 200,
    description: 'Fee estimate with full breakdown',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid estimation parameters',
  })
  async estimateTransaction(
    @Request() req,
    @Body() dto: EstimateTransactionDto,
  ): Promise<FeeEstimateResult> {
    return this.feeEstimatorService.estimateTransaction(req.user.userId, dto);
  }

  @Post('estimate/conversion')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Estimate a currency conversion',
    description:
      'Returns an exchange quote and configured conversion fee. ' +
      'Estimate is valid for 30 seconds.',
  })
  @ApiResponse({
    status: 200,
    description: 'Conversion estimate with fee breakdown',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid conversion parameters',
  })
  async estimateConversion(
    @Request() req,
    @Body() dto: EstimateConversionDto,
  ): Promise<ConversionEstimateResult> {
    return this.feeEstimatorService.estimateConversion(req.user.userId, dto);
  }

  @Post('estimate/batch')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Batch estimate transaction fees',
    description:
      'Estimate fees for up to 20 transactions at once. Useful for payroll previews.',
  })
  @ApiResponse({
    status: 200,
    description: 'Batch fee estimates with total fees',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid batch parameters or exceeds 20 transactions',
  })
  async estimateBatch(
    @Request() req,
    @Body() dto: BatchEstimateDto,
  ): Promise<BatchEstimateResult> {
    return this.feeEstimatorService.estimateBatch(
      req.user.userId,
      dto.transactions,
    );
  }
  @Get('completion-stats')
  @ApiOperation({
    summary: 'Get transaction completion statistics',
    description:
      "Returns average completion time for the authenticated user's " +
      'SEND transactions in the last 30 days.',
  })
  @ApiResponse({
    status: 200,
    description: 'Completion statistics retrieved successfully',
    schema: {
      type: 'object',
      properties: {
        averageCompletionSeconds: { type: 'number', example: 8.5 },
        totalTransactions: { type: 'number', example: 42 },
        periodDays: { type: 'number', example: 30 },
      },
    },
  })
  async getCompletionStats(@Request() req): Promise<UserCompletionStats> {
    return this.confidenceService.getCompletionStats(req.user.userId);
  }
}
