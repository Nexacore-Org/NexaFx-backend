import { IsEnum, IsOptional, IsString } from 'class-validator';
import { KycStatus } from '../entities/kyc-application.entity';

export class ReviewKycDto {
  @IsEnum(KycStatus)
  decision: KycStatus;

  @IsOptional()
  @IsString()
  reason?: string;
}
