import {
  Controller,
  Post,
  Get,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  Req,
  Query,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { SmartfloService } from './smartflo.service';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RoleGuard } from 'src/common/guards/role.guard';
import { Roles } from 'src/common/decorators/roles.decorator';

@ApiTags('IVR')
@Controller('IVR')
export class IVRController {
  constructor(private readonly smartfloService: SmartfloService) { }

  @UseGuards(JwtAuthGuard, RoleGuard)
  @Roles('Admin')
  @Get('myNumbers')
  @ApiOperation({ summary: 'Get all roles' })
  findAll() {
    return this.smartfloService.getCallerIds();
  }

  @UseGuards(JwtAuthGuard, RoleGuard)
  @Roles('Admin')
  @Get('number-setting')
  @ApiOperation({ summary: 'Number currently applied to all IVR employees' })
  getNumberSetting() {
    return this.smartfloService.getIvrSetting();
  }

  @UseGuards(JwtAuthGuard, RoleGuard)
  @Roles('Admin')
  @Post('apply-number-all')
  @ApiOperation({ summary: 'Apply one Smartflo number to every IVR-registered employee (CRM + Smartflo)' })
  applyNumberToAll(@Body() body: { callerId: string }, @Req() req: any) {
    return this.smartfloService.applyNumberToAll(body?.callerId, req.user?.userId);
  }

  @UseGuards(JwtAuthGuard, RoleGuard)
  @Roles('Admin', 'bd')
  @Post('click-to-call')
  @ApiOperation({ summary: 'Click To Call' })
  ClickToCall(@Body() dto: any, @Req() req: any) {
    return this.smartfloService.clickToCall(dto, req.user);
  }


  @Post('webhook/smartflo')
  async handleWebhook(@Body() body: any) {
    console.log('webhook/smartflo')
    await this.smartfloService.hanldeWebhook(body)
    return { success: true };
  }

@Get('webhook/smartflo/callback')
async handleWebhookCallBack(@Query() query: any) {
    console.log('webhook/smartflo/callback')
  await this.smartfloService.hanldeWebhookCallBack(query);
  return { success: true };
}

@Get('webhook/smartflo/callDone')
async handleWebhookCallDone(@Query() query: any) {
    console.log('webhook/smartflo/callback')
  await this.smartfloService.hanldeWebhookCallDone(query);
  return { success: true };
}

  @Post('submit-call-log')
  async submitCallLog(@Body() body: any) {
    await this.smartfloService.updateCallLog(body)
    return {
      success: true,
      message: 'Call log saved',
    };
  }
}
