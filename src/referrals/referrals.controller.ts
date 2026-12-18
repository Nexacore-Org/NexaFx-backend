import { BadRequestException, Controller, Get, Query, Request } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ReferralsService } from './referrals.service';
import { ReferralStatsDto } from './dto/referral-stats.dto';
import { ReferralItemDto } from './dto/referral-item.dto';

@ApiTags('Referrals')
@ApiBearerAuth('access-token')
@Controller('referrals')
export class ReferralsController {
  constructor(private readonly referralsService: ReferralsService) {}

  @Get('stats')
  @ApiOperation({ summary: 'Get my referral stats and referral code' })
  @ApiResponse({
    status: 200,
    description: 'Referral statistics fetched successfully',
    type: ReferralStatsDto,
  })
  async getStats(
    @Request() req: { user: { userId: string } },
  ): Promise<ReferralStatsDto> {
    return this.referralsService.getReferralStats(req.user.userId);
  }

  @Get()
  @ApiOperation({ summary: 'List users referred by the authenticated user' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiResponse({
    status: 200,
    description: 'Referrals fetched successfully',
    type: [ReferralItemDto],
  })
  async getMyReferrals(
    @Request() req: { user: { userId: string } },
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<ReferralItemDto[]> {
    const parsedPage = page ? parseInt(page, 10) : 1;
    const parsedLimit = limit ? parseInt(limit, 10) : 20;
    if (Number.isNaN(parsedPage) || parsedPage < 1) {
      throw new BadRequestException('Invalid page parameter');
    }
    if (Number.isNaN(parsedLimit) || parsedLimit < 1) {
      throw new BadRequestException('Invalid limit parameter');
    }
    if (parsedLimit > 100) {
      throw new BadRequestException('limit must not exceed 100');
    }
    return this.referralsService.getUserReferrals(
      req.user.userId,
      parsedPage,
      parsedLimit,
    );
  }
}
