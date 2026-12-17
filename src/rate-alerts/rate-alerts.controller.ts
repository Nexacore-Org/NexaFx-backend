import {
  Controller,
  Post,
  Get,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  Request,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { RateAlertsService } from './rate-alerts.service';
import { CreateRateAlertDto } from './dto/create-rate-alert.dto';
import { ListRateAlertsDto } from './dto/list-rate-alert.dto';
import { RateAlertResponseDto } from './dto/rate-alert-response.dto';

export interface PaginatedRateAlertsDto {
  data: RateAlertResponseDto[];
  total: number;
  page: number;
  limit: number;
}

@ApiTags('Rate Alerts')
@ApiBearerAuth('access-token')
@Controller('rate-alerts')
export class RateAlertsController {
  constructor(private readonly rateAlertsService: RateAlertsService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new exchange rate alert' })
  @ApiBody({ type: CreateRateAlertDto })
  @ApiResponse({
    status: 201,
    description: 'Rate alert created successfully',
    type: RateAlertResponseDto,
  })
  async createAlert(
    @Request() req: { user: { userId: string } },
    @Body() dto: CreateRateAlertDto,
  ): Promise<RateAlertResponseDto> {
    return this.rateAlertsService.createAlert(req.user.userId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get paginated alerts for authenticated user' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiResponse({
    status: 200,
    description: 'Rate alerts retrieved successfully',
  })
  async getMyAlerts(
    @Request() req: { user: { userId: string } },
    @Query() query: ListRateAlertsDto,
  ): Promise<PaginatedRateAlertsDto> {
    return this.rateAlertsService.getUserAlerts(req.user.userId, query);
  }

  @Patch(':id/reset')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reset (re-activate) one of my triggered rate alerts',
  })
  @ApiResponse({
    status: 200,
    description: 'Rate alert reset successfully',
    type: RateAlertResponseDto,
  })
  async resetAlert(
    @Request() req: { user: { userId: string } },
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<RateAlertResponseDto> {
    return this.rateAlertsService.resetAlert(req.user.userId, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete one of my rate alerts' })
  @ApiResponse({
    status: 200,
    description: 'Rate alert deleted successfully',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean', example: true },
      },
    },
  })
  async deleteAlert(
    @Request() req: { user: { userId: string } },
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ success: boolean }> {
    await this.rateAlertsService.deleteAlert(req.user.userId, id);
    return { success: true };
  }
}
