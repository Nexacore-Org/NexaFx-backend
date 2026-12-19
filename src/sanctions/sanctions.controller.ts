import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  ParseUUIDPipe,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
} from '@nestjs/swagger';
import { SanctionsService } from './sanctions.service';
import { OverrideScreeningDto } from './dto/override-screening.dto';
import { ListScreeningsDto } from './dto/list-screenings.dto';
import { ScreeningStatus } from './entities/kyc-screening.entity';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../users/user.entity';
import {
  CurrentUser,
  CurrentUserPayload,
} from '../auth/decorators/current-user.decorator';

@ApiTags('Sanctions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class SanctionsController {
  constructor(private readonly sanctionsService: SanctionsService) {}

  @Get('v2/sanctions/me')
  @ApiOperation({ summary: 'Get your latest screening result' })
  async getMyScreening(@CurrentUser() user: CurrentUserPayload) {
    const screening = await this.sanctionsService.getLatestScreening(user.userId);
    // Never expose matches/score/override details to the screened user.
    const status =
      screening?.status === ScreeningStatus.CLEAR ? 'VERIFIED' : 'UNDER_REVIEW';
    return { status };
  }

  @Get('admin/sanctions/screenings')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'List all screenings (Admin)' })
  async listScreenings(@Query() query: ListScreeningsDto) {
    return this.sanctionsService.listScreenings(query.status, query.page, query.limit);
  }

  @Patch('admin/sanctions/screenings/:id/override')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Override a WARNING/BLOCKED screening result (Super Admin)',
  })
  @ApiParam({ name: 'id', type: String })
  async overrideScreening(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: OverrideScreeningDto,
    @CurrentUser() user: CurrentUserPayload,
  ) {
    return this.sanctionsService.overrideScreening(id, user.userId, dto.reason);
  }

  @Post('admin/sanctions/screen/:userId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Trigger a manual screening for a user (Admin)' })
  @ApiParam({ name: 'userId', type: String })
  async screenUser(@Param('userId', new ParseUUIDPipe()) userId: string) {
    return this.sanctionsService.screenUser(userId);
  }

  @Post('admin/sanctions/sync-ofac')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Trigger a manual OFAC SDN list sync (Super Admin)',
  })
  async syncOfac() {
    const count = await this.sanctionsService.syncOfacList();
    return { synced: count };
  }
}
