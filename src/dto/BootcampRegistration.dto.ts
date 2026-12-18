import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { LeadSource } from 'src/schema/lead_management/lead.schema';

export class CreateBootcampRegistrationDto {
  @ApiProperty({
    example: 'Abhishek Maurya',
  })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiPropertyOptional({
    example: 'test@example.com',
  })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiProperty({
    example: '9876543210',
  })
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiProperty({
    example: 'Software Developer',
  })
  @IsString()
  @IsNotEmpty()
  profession: string;

  @ApiProperty({
    example: 'Delhi',
  })
  @IsString()
  @IsNotEmpty()
  city: string;

  @ApiProperty({
    enum: LeadSource,
    example: LeadSource.BOOTCAMP,
  })
  @IsEnum(LeadSource)
  source: LeadSource;

  @ApiPropertyOptional({
    example: 'BEYOND THE CRIME SCENE',
    description: 'Bootcamp name (saved as the lead campaign; one lead per person per bootcamp)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  bootcamp?: string;
}

/** Body of POST /bootcamp/payment-status (called by the Upskillab backend). */
export class BootcampPaymentStatusDto {
  @ApiProperty({ example: 1234, description: 'CRM leadId returned by /bootcamp/register' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  leadId: number;

  @ApiProperty({ enum: ['paid', 'failed'] })
  @IsIn(['paid', 'failed'])
  status: 'paid' | 'failed';

  @ApiPropertyOptional({ example: 'Beyond the Crime Scene' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  bootcamp?: string;
}