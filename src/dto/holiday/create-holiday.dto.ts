import { IsBoolean, IsDateString, IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { HolidayType } from 'src/schema/holiday.schema';

export class CreateHolidayDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsDateString()
  date: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsEnum(HolidayType, { message: 'Holiday type must be national, regional, government or not_public' })
  type: HolidayType;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}