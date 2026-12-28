import { IsBoolean, IsDateString, IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { HolidayType } from 'src/schema/holiday.schema';

export class UpdateHolidayDto {
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  name?: string;

  @IsDateString()
  @IsOptional()
  date?: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsEnum(HolidayType, { message: 'Holiday type must be national, regional, government or not_public' })
  @IsOptional()
  type?: HolidayType;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}