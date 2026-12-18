import {
  Body,
  Controller,
  Post,
  UseGuards,
} from '@nestjs/common';

import {
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { BootcampApiKeyGuard } from './bootcamp-api-key.guard';
import { LeadLogic } from 'src/api/lead_management/lead/lead.logic';
import { PaymentService } from 'src/api/order_management/payment/payment.service';
import { BootcampPaymentStatusDto, CreateBootcampRegistrationDto } from 'src/dto/BootcampRegistration.dto';
import { BootCampService } from './bootcamp.service';
;

@ApiTags('Bootcamp')
@Controller('bootcamp')
export class BootcampController {
  constructor(
    private readonly leadLogic: LeadLogic,
    private readonly paymentService: PaymentService,
    private readonly bootCampService: BootCampService,
  ) {}

  @Post('register')
  @ApiOperation({
    summary: 'Register student for bootcamp',
  })
  register(
    @Body() dto: CreateBootcampRegistrationDto,
  ) {
    return this.bootCampService.register(dto);
  }

  @Post('payment-link')
@ApiOperation({
  summary: 'Create Cashfree payment link for bootcamp registration',
})
async createBootcampPaymentLink(
  @Body() body: {
    leadId: number;
    amount: number;
  },
) {
  return this.paymentService.createBootcampPaymentLink(body);
}

  /**
   * Upskillab backend → CRM: the student paid (or the payment failed) on the bootcamp payment page.
   * paid   → lead moves to "Bootcamp Registered"
   * failed → lead stays / goes back to "New Lead" (never downgrades a lead that is already registered)
   */
  @Post('payment-status')
  @UseGuards(BootcampApiKeyGuard)
  @ApiHeader({ name: 'x-api-key', required: true })
  @ApiOperation({ summary: 'Upskillab → CRM: bootcamp payment result (moves the lead stage)' })
  paymentStatus(@Body() dto: BootcampPaymentStatusDto) {
    return this.bootCampService.updatePaymentStatus(dto);
  }

 @Post('payment/webhook')
  @ApiOperation({
    summary: 'Cashfree Bootcamp payment webhook',
  })
  async paymentWebhook(
    @Body() body: any,
  ) {
    return this.bootCampService.handlePaymentWebhook(body);
  }

}