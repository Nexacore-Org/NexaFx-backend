import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  Matches,
  Min,
} from 'class-validator';

/** Registered SMS provider adapter names. */
export const REGISTERED_SMS_PROVIDERS = ['twilio', 'termii', 'infobip', 'mock'] as const;
export type RegisteredSmsProvider = (typeof REGISTERED_SMS_PROVIDERS)[number];

export class CreateSmsRouteDto {
  @ApiProperty({
    example: '+234',
    description:
      'Country calling code (e.g. "+234", "+1") or the literal "default"',
  })
  @IsNotEmpty()
  @Matches(/^(\+\d{1,4}|default)$/, {
    message: 'countryCode must be a country calling code like "+234" or "default"',
  })
  countryCode: string;

  @ApiProperty({
    example: 'twilio',
    enum: REGISTERED_SMS_PROVIDERS,
    description: 'SMS provider adapter name',
  })
  @IsIn(REGISTERED_SMS_PROVIDERS, {
    message: `providerName must be one of: ${REGISTERED_SMS_PROVIDERS.join(', ')}`,
  })
  providerName: RegisteredSmsProvider;

  @ApiPropertyOptional({ example: 0, minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  priority?: number;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
