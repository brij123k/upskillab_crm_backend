import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class ReserveLetterNumberDto {
  @ApiProperty({ enum: ['offer', 'promotion', 'relieving'] })
  @IsIn(['offer', 'promotion', 'relieving'])
  type: 'offer' | 'promotion' | 'relieving';
}

export class SaveOfferLetterDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) number?: string;
  @ApiProperty() @IsString() @MaxLength(120) designation: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) department?: string;
  @ApiProperty({ example: '2026-12-15' }) @Matches(DATE, { message: 'joiningDate must be YYYY-MM-DD' }) joiningDate: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) annualCtc?: number;
  @ApiProperty({ description: 'Uploaded PDF (S3 url)' }) @IsString() fileUrl: string;
}

export class SendOfferLetterDto {
  @ApiPropertyOptional({ description: 'Frontend origin used for the public link' }) @IsOptional() @IsString() baseUrl?: string;
}

export class ApproveAccountDto {
  @ApiPropertyOptional({ description: 'Change the expected joining date' })
  @IsOptional()
  @Matches(DATE, { message: 'joiningDate must be YYYY-MM-DD' })
  joiningDate?: string;
}

export class ActivateJoiningDto {
  @ApiPropertyOptional() @IsOptional() @Matches(DATE, { message: 'joinedOn must be YYYY-MM-DD' }) joinedOn?: string;
  @ApiProperty({ description: 'Company email – also becomes the CRM login email' }) @IsString() @MaxLength(160) companyEmail: string;
  @ApiProperty() @IsString() @MaxLength(160) companyEmailPassword: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) mailLoginUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) crmLoginUrl?: string;
  @ApiPropertyOptional({ description: 'Already joined: only email the details again (a new CRM password is generated)' }) @IsOptional() @IsBoolean() resendOnly?: boolean;
}

export class OfferResponseDto {
  @ApiProperty() @IsBoolean() accept: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}

export class PromotionLetterDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) number?: string;
  @ApiProperty() @IsString() fileUrl: string;
  @ApiProperty() @IsString() @MaxLength(120) newDesignation: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) previousDesignation?: string;
  @ApiProperty() @Matches(DATE, { message: 'effectiveDate must be YYYY-MM-DD' }) effectiveDate: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) newAnnualCtc?: number;
  @ApiPropertyOptional({ description: 'Also email it to the employee' }) @IsOptional() @IsBoolean() send?: boolean;
}

export class RelievingLetterDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) number?: string;
  @ApiProperty() @IsString() fileUrl: string;
  @ApiPropertyOptional({ description: 'Also email it to the employee' }) @IsOptional() @IsBoolean() send?: boolean;
}
