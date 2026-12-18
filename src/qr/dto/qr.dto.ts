import { IsNotEmpty, IsNumber, IsOptional, IsPositive, IsString, MaxLength } from 'class-validator';

export class GenerateDynamicQrDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  merchantId: string;

  @IsNumber()
  @IsPositive()
  amount: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  reference: string;

  @IsString()
  @IsOptional()
  @MaxLength(10)
  currency?: string;
}

export class ScanQrDto {
  @IsString()
  @IsNotEmpty()
  payload: string;
}
