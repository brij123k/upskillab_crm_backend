import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsDateString,
  IsObject,
  IsBoolean,
  IsNotEmpty,
  Max,
  Min,
} from 'class-validator';
import { OrderPunchedFor, OrderType, PaymentMode } from 'src/schema/order_Management/order.schema';
import { OrderPaymentSourcesDto } from './order-payment.dto';

/**
 * Payment information can be sent in two ways:
 *  - v2 (recommended): lumpsumPayments[] / loans[] / subscriptions[] / credits[]
 *    (inherited from OrderPaymentSourcesDto)
 *  - legacy: a single lumpsumDetails / loanDetails / subscriptionDetails
 *    object selected by paymentMode (old clients – mapped to v2 server side).
 * In both cases planned payment coverage + credits must equal finalFee.
 */
export class CreateOrderDto extends OrderPaymentSourcesDto {
  @ApiProperty()
  @IsString()
  mobile: string;

  @ApiPropertyOptional()
  @IsString()
  email: string;

  @ApiProperty()
  @IsString()
  studentName: string;

  @ApiPropertyOptional()
  @IsString()
  fatherName: string;

  @ApiPropertyOptional()
  @IsDateString()
  dob: Date;

  @ApiPropertyOptional()
  @IsString()
  education: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'Address is required' })
  address: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'City is required' })
  city: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'State is required' })
  state: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'Pool (course vertical) is required' })
  courseVertical: string;

  @ApiPropertyOptional()
  @IsString()
  courseName: string;

  @ApiPropertyOptional()
  @IsString()
  courseDuration: string;

  @ApiProperty()
  @IsNumber()
  totalFee: number;

  @ApiProperty()
  @IsNumber()
  finalFee: number;

  @ApiPropertyOptional()
  @IsNumber()
  discount: number;

  @ApiPropertyOptional()
  @IsBoolean()
  GSTEnabled: boolean;

  /** GST rate in % (default 18 when GST is on). The amount is worked out on the server. */
  @ApiPropertyOptional({ default: 18 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  GSTPercentage?: number;

  /** Kept for old clients: ignored when GSTPercentage is sent (the server computes it). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  GSTAmount?: number;

  @ApiPropertyOptional({
    enum: PaymentMode,
    description:
      'Optional for v2 payloads (derived from the payment sources). Required to select the legacy *Details object.',
  })
  @IsOptional()
  @IsEnum(PaymentMode)
  paymentMode?: PaymentMode;

  @ApiPropertyOptional()
  @IsDateString()
  orderDate: Date;

  @ApiPropertyOptional()
  @IsDateString()
  feeDepositDate: Date;

  @ApiPropertyOptional()
  @IsString()
  remarks: string;

  // Legacy single-object payment details (still accepted, mapped to v2)
  @ApiPropertyOptional({ deprecated: true })
  @IsObject()
  @IsOptional()
  loanDetails?: any;

  @ApiPropertyOptional({ deprecated: true })
  @IsObject()
  @IsOptional()
  subscriptionDetails?: any;

  @ApiPropertyOptional({ deprecated: true })
  @IsObject()
  @IsOptional()
  lumpsumDetails?: any;

  /**
   * Registration: only the registration amount is taken now (one lumpsum
   * entry, not balanced against the fee). Admission (default): full order.
   * On update, sending Admission for a Registration order converts it.
   */
  @ApiPropertyOptional({ enum: OrderType })
  @IsOptional()
  @IsEnum(OrderType)
  orderType?: OrderType;

  /** Registration amount (Registration orders). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  registrationAmount?: number;

  /** Date the registration amount was paid (Registration orders). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  registrationDate?: string;

  /** Sales lead (Lead.leadId) the order is created from – logged in lead history. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  leadId?: number;

  /** Manager punching for: self (default) | subordinate (counsellorId) | company. */
  @ApiPropertyOptional({ enum: OrderPunchedFor })
  @IsOptional()
  @IsEnum(OrderPunchedFor)
  punchedFor?: OrderPunchedFor;

  /** Team member the order is credited to (punchedFor = subordinate). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  counsellorId?: string;
}

import { PartialType } from '@nestjs/swagger';

export class UpdateOrderDto extends PartialType(CreateOrderDto) {}
