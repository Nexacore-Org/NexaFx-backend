import {
  IsString,
  IsNumber,
  IsDateString,
  IsOptional,
  IsEnum,
  Min,
  MaxLength,
  IsNotEmpty,
  ValidateIf,
  registerDecorator,
  ValidationOptions,
  ValidationArguments,
} from 'class-validator';
import { AutoDepositFrequency } from '../enum/auto-deposit-frequency.enum';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';

export const VAULT_SUPPORTED_CURRENCIES = ['XLM', 'USDC', 'USD', 'EUR', 'BTC'];

/** Maximum vault term: 10 years in ms */
const MAX_VAULT_TERM_MS = 10 * 365 * 24 * 60 * 60 * 1000;

function IsInSupportedCurrencies(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isInSupportedCurrencies',
      target: (object as any).constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: any) {
          return (
            typeof value === 'string' &&
            VAULT_SUPPORTED_CURRENCIES.includes(value.toUpperCase())
          );
        },
        defaultMessage() {
          return `currency must be one of: ${VAULT_SUPPORTED_CURRENCIES.join(', ')}`;
        },
      },
    });
  };
}

function IsFutureDate(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isFutureDate',
      target: (object as any).constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: any) {
          if (!value) return false;
          const date = new Date(value);
          if (isNaN(date.getTime())) return false;
          const now = new Date();
          if (date <= now) return false;
          if (date.getTime() - now.getTime() > MAX_VAULT_TERM_MS) return false;
          return true;
        },
        defaultMessage(_args: ValidationArguments) {
          return 'unlockAt must be a future date and cannot exceed 10 years from now';
        },
      },
    });
  };
}

export class CreateVaultDto {
  @ApiProperty({ example: 'Emergency Fund', maxLength: 255 })
  @IsNotEmpty()
  @IsString()
  @MaxLength(255)
  name: string;

  @ApiProperty({
    example: 'XLM',
    description: `Supported: ${VAULT_SUPPORTED_CURRENCIES.join(', ')}`,
  })
  @IsNotEmpty()
  @IsString()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.toUpperCase() : value,
  )
  @IsInSupportedCurrencies({
    message: `currency must be one of: ${VAULT_SUPPORTED_CURRENCIES.join(', ')}`,
  })
  currency: string;

  @ApiProperty({ example: 1000, minimum: 0.00000001 })
  @IsNumber()
  @Min(0.00000001, { message: 'targetAmount must be greater than 0' })
  targetAmount: number;

  @ApiProperty({
    example: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
    description: 'Must be a future date, max 10 years from now',
  })
  @IsDateString()
  @IsFutureDate()
  unlockAt: string;

  @ApiProperty({ required: false, minimum: 0.00000001 })
  @IsOptional()
  @IsNumber()
  @Min(0.00000001, { message: 'autoDepositAmount must be greater than 0' })
  autoDepositAmount?: number;

  @ApiProperty({ required: false, enum: AutoDepositFrequency })
  @IsOptional()
  @IsEnum(AutoDepositFrequency)
  autoDepositFrequency?: AutoDepositFrequency;

  /** Require both auto-deposit fields together */
  @ValidateIf((o) => o.autoDepositAmount !== undefined)
  @IsEnum(AutoDepositFrequency, {
    message: 'autoDepositFrequency is required when autoDepositAmount is set',
  })
  get _autoDepositFrequencyRequired(): AutoDepositFrequency | undefined {
    return this.autoDepositFrequency;
  }

  @ValidateIf((o) => o.autoDepositFrequency !== undefined)
  @IsNumber(
    {},
    {
      message: 'autoDepositAmount is required when autoDepositFrequency is set',
    },
  )
  @Min(0.00000001)
  get _autoDepositAmountRequired(): number | undefined {
    return this.autoDepositAmount;
  }
}
