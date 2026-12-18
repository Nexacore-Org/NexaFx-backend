import { IsArray, IsOptional, IsString, Matches } from 'class-validator';

export class UpdateCardControlsDto {
  @IsOptional()
  @IsString()
  @Matches(/^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/, {
    message: 'spendLimit must be a positive decimal string',
  })
  spendLimit?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  blockedMccs?: string[];
}
