import {
  Controller,
  ForbiddenException,
  Body,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/common/decorators/roles.decorator';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RoleGuard } from 'src/common/guards/role.guard';
import { PermissionGuard } from 'src/common/guards/permission.guard';
import { RequirePermission } from 'src/common/decorators/permission.decorator';
import { PERMISSIONS } from 'src/common/constants/permissions.constant';
import { isAdminUser } from 'src/common/utils/has-permission.util';
import { RazorpaySubscriptionService } from './razorpay-subscription.service';
import { SubscriptionReportService } from './subscription-report.service';

@ApiTags('Razorpay')
@Controller('razorpay')
export class RazorpayController {
  constructor(
    private readonly service: RazorpaySubscriptionService,
    private readonly report: SubscriptionReportService,
  ) {}

  /** Subscriptions page: every installment payment received (scoped, see SubscriptionReportService). */
  @UseGuards(JwtAuthGuard)
  @Get('report/payments')
  reportPayments(@Req() req: any, @Query() query: any) {
    return this.report.payments(req.user, query);
  }

  /** Subscriptions page: subscriptions with paid / next due / overdue (scoped). */
  @UseGuards(JwtAuthGuard)
  @Get('report/subscriptions')
  reportSubscriptions(@Req() req: any, @Query() query: any) {
    return this.report.subscriptions(req.user, query);
  }

  /** Razorpay dashboard → Webhooks → URL: <backend>/razorpay/webhook (public, HMAC-verified). */
  @Post('webhook')
  @HttpCode(200)
  @ApiOperation({ summary: 'Razorpay webhook (subscription.* events)' })
  webhook(@Req() req: any) {
    return this.service.handleWebhook(req);
  }

  /** Create (or retry after a failure) the Razorpay subscriptions of an approved order. Admin only. */
  @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
  @Roles('Admin', 'bd')
  @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.APPROVE)
  @Post('subscriptions/:orderId')
  create(@Param('orderId') orderId: string, @Req() req: any) {
    if (!isAdminUser(req.user) && !req.user?.isSuperAdmin) {
      throw new ForbiddenException('Only an admin can create the Razorpay subscription');
    }
    return this.service.createForOrder(orderId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('subscriptions/:orderId')
  list(@Param('orderId') orderId: string, @Req() req: any) {
    return this.service.listForOrder(orderId, req.user);
  }

  /**
   * One-time payment link for an overdue installment (due date passed, not paid).
   * Body { regenerate?: boolean } – cancels the open link and makes a new one.
   */
  @UseGuards(JwtAuthGuard)
  @Post('installment-link/:subscriptionDocId/:installmentNo')
  installmentLink(
    @Param('subscriptionDocId') subscriptionDocId: string,
    @Param('installmentNo') installmentNo: string,
    @Req() req: any,
    @Body() body: { regenerate?: boolean } = {},
  ) {
    return this.service.createInstallmentLink(subscriptionDocId, Number(installmentNo), req.user, {
      regenerate: !!body?.regenerate,
    });
  }

  /** Run the overdue-installment check now (same as the daily cron). Admin only. */
  @UseGuards(JwtAuthGuard, RoleGuard)
  @Roles('Admin')
  @Post('overdue/run')
  runOverdue(@Req() req: any) {
    if (!isAdminUser(req.user) && !req.user?.isSuperAdmin) {
      throw new ForbiddenException('Admin only');
    }
    return this.service.notifyOverdueInstallments();
  }
}
