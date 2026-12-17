import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MinLength,
  MaxLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { UserKycTier } from '../../users/user.entity';

export class RejectKycDto {
  @ApiProperty({
    description:
      'Reason for rejection. This will be sent to the user via email.',
    example: 'Document image is blurry. Please upload a clearer photo.',
    maxLength: 255,
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(255)
  reason: string;

  @ApiProperty({
    description:
      'If true, sets status to RESUBMISSION_REQUIRED instead of REJECTED. Defaults to false.',
    required: false,
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  requireResubmission?: boolean;
}

export class ResubmitKycDto {
  @ApiProperty({
    description: 'Target KYC tier to resubmit for',
    enum: [UserKycTier.STANDARD, UserKycTier.ENHANCED],
    required: false,
  })
  @IsOptional()
  @IsEnum(UserKycTier)
  targetTier?: UserKycTier.STANDARD | UserKycTier.ENHANCED;
}
