import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsInt, IsOptional, Max, Min } from 'class-validator';
import { KycStatus } from '../../kyc/entities/kyc-application.entity';
import { UserKycTier } from '../../users/user.entity';

const KycQueueTier = {
  STANDARD: UserKycTier.STANDARD,
  ENHANCED: UserKycTier.ENHANCED,
};

export class KycQueueQueryDto {
  @ApiPropertyOptional({ enum: KycQueueTier })
  @IsOptional()
  @IsEnum(KycQueueTier)
  tier?: UserKycTier.STANDARD | UserKycTier.ENHANCED;

  @ApiPropertyOptional({ enum: KycStatus })
  @IsOptional()
  @IsEnum(KycStatus)
  status?: KycStatus;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
