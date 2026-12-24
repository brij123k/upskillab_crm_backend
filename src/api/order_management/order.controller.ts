import {
    Body,
    Controller,
    Get,
    Param,
    Patch,
    Post,
    Query,
    Req,
    Res,
    UseGuards,
    ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { OrderService } from './order.service';
import { CreateOrderDto, UpdateOrderDto } from 'src/dto/order_management/create-order.dto';
import { Roles } from 'src/common/decorators/roles.decorator';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RoleGuard } from 'src/common/guards/role.guard';
import { PermissionGuard } from 'src/common/guards/permission.guard';
import { OrderFilterDto } from 'src/dto/order_management/orderFilterDto.dto';
import { isAdminUser } from 'src/common/utils/has-permission.util';
import { RequirePermission } from 'src/common/decorators/permission.decorator';
import { PERMISSIONS } from 'src/common/constants/permissions.constant';
import {
    MarkCreditPaidDto,
    PendingCreditReportQueryDto,
    RevertCreditPaymentDto,
    UpdateOrderFinancialsDto,
} from 'src/dto/order_management/order-payment.dto';
import { PendingCreditService } from './credits/pending-credit.service';
import { PendingCreditNotificationService } from './credits/pending-credit-notification.service';
import { OrderTargetReportService } from './reports/order-target-report.service';
import { OrderLmsService } from './lms/order-lms.service';
import { RazorpaySubscriptionService } from './razorpay/razorpay-subscription.service';
import { OrderApprovalService } from './approval/order-approval.service';
import { PendingOrderTaskService } from './pending-tasks/pending-order-task.service';
@ApiTags('Order')
@Controller('order')
export class OrderController {
    constructor(
        private readonly service: OrderService,
        private readonly pendingCreditService: PendingCreditService,
        private readonly pendingCreditNotifications: PendingCreditNotificationService,
        private readonly targetReport: OrderTargetReportService,
        private readonly lms: OrderLmsService,
        private readonly razorpay: RazorpaySubscriptionService,
        private readonly approvals: OrderApprovalService,
        private readonly pendingTasks: PendingOrderTaskService,
    ) { }

    /* ============ ORDER WORKFLOW (MOM 2026-12-19) – declared before ':id' ============ */

    /** Team members a manager can punch an order for (+ company option). */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('workflow/punch-options')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.CREATE)
    punchOptions(@Req() req: any) {
        return this.service.punchOptions(req.user);
    }

    /** Leads at Registration / Admission Done of the logged-in user without an order (mandatory pop-up). */
    @UseGuards(JwtAuthGuard)
    @Get('workflow/pending-tasks/mine')
    myPendingTasks(@Req() req: any) {
        return this.pendingTasks.mine(req.user);
    }

    /** Admin: all; seniors: their team. Query: status(open|done|cancelled|all), stage, userId, from, to, search. */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('workflow/pending-tasks')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ)
    pendingTasksList(@Query() query: any, @Req() req: any) {
        return this.pendingTasks.list(query, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Post('workflow/pending-tasks/:id/cancel')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ)
    cancelPendingTask(@Param('id') id: string, @Body() body: any, @Req() req: any) {
        return this.pendingTasks.cancel(id, body?.reason, req.user);
    }

    /** Orders waiting for the logged-in manager (mandatory pop-up); admins get their queue non-blocking. */
    @UseGuards(JwtAuthGuard)
    @Get('workflow/approvals/mine')
    myApprovals(@Req() req: any) {
        return this.approvals.mine(req.user);
    }

    /** Pending approvals across teams (admin: all; seniors: their team). */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('workflow/approvals')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ)
    approvalsList(@Query() query: any, @Req() req: any) {
        return this.approvals.list(query, req.user);
    }

    /** Reject (remarks required). Manager of the team or admin. */
    @UseGuards(JwtAuthGuard, RoleGuard)
    @Roles('Admin', 'bd')
    @Patch('reject/:id')
    reject(@Param('id') id: string, @Body() body: any, @Req() req: any) {
        return this.approvals.decide(id, 'reject', body?.remarks, req.user);
    }

    /** Send back for correction (remarks required). Manager of the team or admin. */
    @UseGuards(JwtAuthGuard, RoleGuard)
    @Roles('Admin', 'bd')
    @Patch('send-back/:id')
    sendBack(@Param('id') id: string, @Body() body: any, @Req() req: any) {
        return this.approvals.decide(id, 'send_back', body?.remarks, req.user);
    }

    /**
     * Existing order of a student for the create form (by email / mobile / lead):
     * a Registration is opened as the admission, an Admission is reported.
     * Declared before ':id' so "lookup" is not read as an order id.
     */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('lookup/student')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.CREATE)
    lookupStudent(@Query() query: any, @Req() req: any) {
        return this.service.lookupStudentOrder(query, req.user);
    }

    /**
     * Team-wise order report for a month: registrations, admissions, booked /
     * realised / unrealised revenue vs the monthly revenue target (Targets).
     * Non-admins see themselves and the people under them.
     */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('report/target-achievement')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ)
    targetAchievementReport(@Query() query: any, @Req() req: any) {
        return this.targetReport.report(query, req.user);
    }

    /** Orders behind the report numbers (one row: userId; all rows of the view: no userId). */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('report/target-achievement/orders')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ)
    targetAchievementOrders(@Query() query: any, @Req() req: any) {
        return this.targetReport.details(query, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Post()
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.CREATE,
    )
    create(@Body() dto: CreateOrderDto, @Req() req) {
        return this.service.createOrder(dto, req.user.userId, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get()
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.READ,
    )
    getAll(@Query() query: any, @Req() req) {
        return this.service.findAll(query, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get(':id')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.READ,
    )
    async getOne(@Param('id') id: string, @Req() req: any) {
        await this.service.assertOrderAccess(id, req.user);
        return this.service.findById(id);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Patch(':id')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.UPDATE,
    )
    async update(@Param('id') id: string, @Body() dto: UpdateOrderDto, @Req() req: any) {
        await this.service.assertOrderAccess(id, req.user);
        return this.service.update(id, dto, req.user);
    }

    /**
     * Registration -> Admission from the create form (same record; email is
     * unique). Needs create permission and access to the order (own / team).
     */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Post(':id/admission')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.CREATE)
    async convertToAdmission(@Param('id') id: string, @Body() dto: UpdateOrderDto, @Req() req: any) {
        await this.service.assertOrderAccess(id, req.user);
        return this.service.convertToAdmission(id, dto, req.user);
    }

    // ================= PAYMENT SOURCES & CREDITS =================

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get(':id/financials')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.READ,
    )
    @ApiOperation({ summary: 'Payment sources, credits, planned coverage and actual received revenue of an order' })
    async getFinancials(@Param('id') id: string, @Req() req: any) {
        await this.service.assertOrderAccess(id, req.user);
        return this.service.getFinancialSummary(id);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Patch(':id/financials')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.UPDATE,
    )
    @ApiOperation({
        summary:
            'Add/update lumpsum, loan, subscription entries and credits. The whole order is re-validated. Approved orders additionally require the approve permission; recording received money on an approved order requires record_payment (not while the order waits for approval); reductions/refunds require revert_payment.',
    })
    async updateFinancials(
        @Param('id') id: string,
        @Body() dto: UpdateOrderFinancialsDto,
        @Req() req: any,
    ) {
        await this.service.assertOrderAccess(id, req.user);
        return this.service.updateFinancials(id, dto, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Post(':id/credits/:creditId/pay')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.RECORD_PAYMENT,
    )
    @ApiOperation({ summary: 'Mark a credit Paid with a verified payment reference' })
    async markCreditPaid(
        @Param('id') id: string,
        @Param('creditId') creditId: string,
        @Body() dto: MarkCreditPaidDto,
        @Req() req: any,
    ) {
        await this.service.assertOrderAccess(id, req.user);
        return this.service.markCreditPaid(id, creditId, dto, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Post(':id/credits/:creditId/revert')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.REVERT_PAYMENT,
    )
    @ApiOperation({ summary: 'Revert a Paid credit to Pending/Overdue (audited, reason required)' })
    async revertCreditPayment(
        @Param('id') id: string,
        @Param('creditId') creditId: string,
        @Body() dto: RevertCreditPaymentDto,
        @Req() req: any,
    ) {
        await this.service.assertOrderAccess(id, req.user);
        return this.service.revertCreditPayment(id, creditId, dto.reason, req.user);
    }

    // ================= PENDING CREDITS =================

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('report/pending-credits')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.PENDING_CREDITS,
    )
    @ApiOperation({
        summary:
            'Pending credit report (approved orders). Admins see all orders; other users see their own and their team\'s.',
    })
    pendingCreditsReport(@Query() query: PendingCreditReportQueryDto, @Req() req: any) {
        return this.pendingCreditService.getReport(query, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin')
    @Get('report/pending-credits/notifications')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.PENDING_CREDITS,
    )
    @ApiOperation({ summary: 'Execution history of the daily pending-credit notification' })
    pendingCreditNotificationHistory(@Query('page') page?: string, @Query('limit') limit?: string) {
        return this.pendingCreditNotifications.getHistory(
            Math.max(1, Number(page) || 1),
            Math.min(100, Math.max(1, Number(limit) || 20)),
        );
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin')
    @Post('report/pending-credits/notifications/run')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.PENDING_CREDITS,
    )
    @ApiOperation({ summary: 'Run the pending-credit notification now (credits already notified today are skipped)' })
    runPendingCreditNotifications(@Req() req: any) {
        return this.pendingCreditNotifications.run('MANUAL', req.user?.userId);
    }

    // @UseGuards(JwtAuthGuard, RoleGuard)
    // @Roles('Admin', 'bd')
    // @Patch('cancel/:id')
    // cancel(@Param('id') id: string) {
    //     return this.service.cancelOrder(id);
    // }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Patch('approve/:id')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.APPROVE,
    )
    @ApiOperation({
        summary:
            'Admin approval. Body { createLmsUser?: boolean, lmsBatchId?: string } – when createLmsUser is true the order is also sent to Upskillab to create the LMS student (a failure there does not undo the approval; see the returned lms result).',
    })
    async approve(
        @Param('id') id: string,
        @Req() req: any,
        @Body() body: { createLmsUser?: boolean; lmsBatchId?: string } = {},
    ) {
        // Final approval is the Admin's step; other approvers use the HR approval.
        if (!isAdminUser(req.user) && !req.user?.isSuperAdmin) {
            throw new ForbiddenException('Only an admin can give the final approval. Use manager approval instead.');
        }
        const approvedBy = req.user.userId;
        const result: any = await this.service.approveOrder(id, approvedBy, req.user);

        // Subscription plans → Razorpay autopay (a failure does not undo the approval;
        // the admin can retry with POST /razorpay/subscriptions/:orderId).
        let razorpay: any;
        try {
            razorpay = await this.razorpay.createForOrder(id);
        } catch (e: any) {
            razorpay = { ok: false, results: [], message: `Could not create the Razorpay subscription: ${e?.message}` };
        }

        let lms: any;
        if (body?.createLmsUser) {
            try {
                lms = await this.lms.send(id, approvedBy, body.lmsBatchId || undefined);
            } catch (e: any) {
                lms = { ok: false, status: 'failed', error: e?.message, message: `Could not create the LMS user: ${e?.message}` };
            }
        }
        const extras = { razorpayResult: razorpay, ...(lms ? { lmsResult: lms } : {}) };
        const plain = result?.toObject ? result.toObject() : result;
        return plain && typeof plain === 'object' ? { ...plain, ...extras } : { result: plain, ...extras };
    }

    /** Send (or re-send after a failure) an approved order to Upskillab to create the LMS student. Admin only. */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Post(':id/lms')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.APPROVE)
    sendToLms(@Param('id') id: string, @Req() req: any, @Body() body: { lmsBatchId?: string } = {}) {
        if (!isAdminUser(req.user) && !req.user?.isSuperAdmin) {
            throw new ForbiddenException('Only an admin can create the LMS user');
        }
        return this.lms.send(id, req.user.userId, body?.lmsBatchId || undefined);
    }

    /** Push the current amounts of a linked order to Upskillab now. */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Post(':id/lms/sync')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.APPROVE)
    syncLms(@Param('id') id: string) {
        return this.lms.sync(id);
    }

    /** Upskillab approval status of a linked order. */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get(':id/lms/status')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ)
    lmsStatus(@Param('id') id: string) {
        return this.lms.refreshStatus(id);
    }

    /**
     * Manager (first-level) approval by a senior of the order's creator who has
     * orders:approve or orders:manager_approve. Admin approval is still required.
     */
    @UseGuards(JwtAuthGuard, RoleGuard)
    @Roles('Admin', 'bd')
    @Patch('manager-approve/:id')
    managerApprove(@Param('id') id: string, @Req() req: any) {
        return this.service.managerApproveOrder(id, req.user);
    }

    /** Invoice PDF (same document that is emailed after admin approval). */
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get(':id/invoice')
    @RequirePermission(PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ)
    async invoice(@Param('id') id: string, @Req() req: any, @Res() res: any) {
        await this.service.assertOrderAccess(id, req.user);
        const out = await this.service.invoicePdf(id);
        if (!out) return res.status(404).json({ message: 'Order not found' });
        const name = `Upskillab-Invoice-${out.order.invoiceNumber || String(out.order._id).slice(-6)}.pdf`;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${name}"`);
        return res.send(out.buffer);
    }

    @UseGuards(JwtAuthGuard, RoleGuard)
    @Roles('Admin', 'bd')
    @Get('report/payment')
    report() {
        return this.service.paymentReport();
    }

   @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd')
@RequirePermission(
    PERMISSIONS.Orders.MODULE,
    PERMISSIONS.Orders.ACTIONS.READ,
)
@Get('report/consultant-performance')
consultantPerformanceReport(@Query() query: any) {
    return this.service.consultantPerformanceReport(query);
}

@UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd')
@RequirePermission(
    PERMISSIONS.Orders.MODULE,
    PERMISSIONS.Orders.ACTIONS.READ,
)
@Get('report/consultant-performance/team')
@ApiOperation({
    summary:
        'Get consultant performance hierarchy with direct team members',
})
consultantPerformanceTeamReport(@Query() query: any) {
    return this.service.consultantPerformanceTeamReport(query);
}

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd')
@RequirePermission(
  PERMISSIONS.Orders.MODULE,
  PERMISSIONS.Orders.ACTIONS.READ,
)
@Get('report/consultant-performance/details')
consultantPerformanceDetails(@Query() query: any) {
  return this.service.consultantPerformanceDetails(query);
}

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.READ,
    )
    @ApiOperation({ summary: 'Get employee utilization report with lead assignment, dial metrics, PCAT, registration, and admission counts', description: 'activityDateFilter (today|week|month) or activityDateFrom + activityDateTo switches to employee activity: leads assigned / created, calls made and stage changes made by the employee in the period. The assigned/created filters are ignored then.' })
    @Get('report/employee-pool-utilization')
    employeePoolUtilizationReport(@Query() query: any) {
        return this.service.employeePoolUtilizationReport(query);
    }

@UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd')
@RequirePermission(
  PERMISSIONS.Orders.MODULE,
  PERMISSIONS.Orders.ACTIONS.READ,
)
@ApiOperation({
  summary:
    'Get employee utilization hierarchy with direct team members',
  description:
    'Supports the same activityDateFilter / activityDateFrom / activityDateTo as the main report.',
})
@Get('report/employee-pool-utilization/team')
employeePoolUtilizationTeamReport(@Query() query: any) {
  return this.service.employeePoolUtilizationTeamReport(query);
}

    @Get('report/employee-stage-leads')
    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @RequirePermission(
        PERMISSIONS.REPORTS.MODULE,
        PERMISSIONS.REPORTS.ACTIONS.READ,
    )
    @ApiOperation({
        summary: 'Get employee leads by stage',
    })
    employeeStageLeads(
        @Query() query: any,
    ) {
        return this.service.employeeStageLeads(query);
    }


    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.READ,
    )
    @Get('report/source-campaign-wise-lead-revenue')
    @ApiOperation({ summary: 'Get source and campaign wise lead and revenue report' })
    sourceCampaignWiseLeadRevenueReport(@Query() query: any) {
        return this.service.sourceCampaignWiseLeadRevenueReport(query);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.READ,
    )
    @Get('report/state-lead-stage-revenue')
    @ApiOperation({ summary: 'Get state and lead stage wise revenue report' })
    stateLeadStageRevenueReport(@Query() query: any) {
        return this.service.stateLeadStageRevenueReport(query);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd')
@RequirePermission(
  PERMISSIONS.Orders.MODULE,
  PERMISSIONS.Orders.ACTIONS.READ,
)
@Get('report/employee-pool-revenue')
@ApiOperation({
  summary: 'Get employee pool revenue report grouped by month',
})
employeePoolRevenueReport(@Query() query: any) {
  return this.service.employeePoolRevenueReport(query);
}


@UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd')
@RequirePermission(
  PERMISSIONS.Orders.MODULE,
  PERMISSIONS.Orders.ACTIONS.READ,
)
@Get('report/employee-pool-revenue/team')
@ApiOperation({
  summary: 'Get direct team employee pool revenue report',
})
employeePoolRevenueTeamReport(@Query() query: any) {
  return this.service.employeePoolRevenueTeamReport(query);
}

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Get('loan/loan-emi')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.LOANS,
    )
    getAllEmi(@Req() req: any, @Query() query: any) {
        return this.service.getAllEmi(query, req.user);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Patch('loan/loan-emi/:id')

    updateEnstallments(@Req() req: any, @Body() dto: any, @Param('id') id: string) {
        return this.service.updateInstallments(dto, req.user, id);
    }

    @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
    @Roles('Admin', 'bd')
    @Patch('loan/reminder/:id')
    @RequirePermission(
        PERMISSIONS.Orders.MODULE,
        PERMISSIONS.Orders.ACTIONS.SENDREMINDERS,
    )
    sendReminder(@Param('id') id: string, @Body() dto: any) {
        return this.service.sendReminder(id, dto);
    }


   @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd')
@RequirePermission(
  PERMISSIONS.Orders.MODULE,
  PERMISSIONS.Orders.ACTIONS.READ,
)
@Get('report/monthly-revenue-graph')
@ApiOperation({
  summary: 'Get monthly revenue graph for current user/team',
})
monthlyRevenueGraph(
  @Req() req: any,
  @Query() query: any,
) {
  return this.service.monthlyRevenueGraph(
    query,
    req.user,
  );
}

    // @Get('subscription/:orderId')
    // getSubscription(@Param('orderId') orderId: string) {
    //     return this.subscriptionModel.findOne({ orderId });
    // }

    //     @Get('subscription/:orderId')
    // getSubscription(@Param('orderId') orderId: string) {
    //   return this.subscriptionModel.findOne({ orderId });
    // }
}
