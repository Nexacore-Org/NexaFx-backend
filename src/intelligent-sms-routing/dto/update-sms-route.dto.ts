import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Matches,
  Min,
} from 'class-validator';
import { REGISTERED_SMS_PROVIDERS, type RegisteredSmsProvider } from './create-sms-route.dto';

export class UpdateSmsRouteDto {
  @ApiPropertyOptional({
    example: '+234',
    description:
      'Country calling code (e.g. "+234", "+1") or the literal "default"',
  })
  @IsOptional()
  @Matches(/^(\+\d{1,4}|default)$/, {
    message: 'countryCode must be a country calling code like "+234" or "default"',
  })
  countryCode?: string;

  @ApiPropertyOptional({
    example: 'termii',
    enum: REGISTERED_SMS_PROVIDERS,
  })
  @IsOptional()
  @IsIn(REGISTERED_SMS_PROVIDERS, {
    message: `providerName must be one of: ${REGISTERED_SMS_PROVIDERS.join(', ')}`,
  })
  providerName?: RegisteredSmsProvider;

  @ApiPropertyOptional({ example: 1, minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  priority?: number;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
