import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RoleGuard } from 'src/common/guards/role.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import {
  ActivateJoiningDto,
  ApproveAccountDto,
  OfferResponseDto,
  PromotionLetterDto,
  RelievingLetterDto,
  ReserveLetterNumberDto,
  SaveOfferLetterDto,
  SendOfferLetterDto,
} from 'src/dto/hr/letters.dto';
import { LettersService } from './letters.service';

/**
 * HR letters on the Upskillab letterhead. The PDF is built in the browser,
 * uploaded through /hr/upload, and its url is saved / emailed here.
 */
@ApiTags('HR Letters')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RoleGuard)
@Roles('Admin', 'bd', 'hr')
@Controller('letters')
export class LettersController {
  constructor(private readonly service: LettersService) {}

  @Get('access')
  access(@Req() req: any) {
    return this.service.access(req.user);
  }

  @Post('number')
  @ApiOperation({ summary: 'Reserve the next reference number for a letter' })
  number(@Body() dto: ReserveLetterNumberDto, @Req() req: any) {
    return this.service.reserveNumber(dto.type, req.user);
  }

  @Get('employee/:id')
  @ApiOperation({ summary: 'Employee details used to fill the letter templates' })
  employee(@Param('id') id: string, @Req() req: any) {
    return this.service.employeeData(id, req.user);
  }

  @Get('annexure/:id')
  @ApiOperation({ summary: 'Annexure I – compensation details of the current salary structure (own, or HR)' })
  annexure(@Param('id') id: string, @Req() req: any) {
    return this.service.annexureData(id, req.user);
  }

  /* offer letter → joining */

  @Post('offer/:id')
  @ApiOperation({ summary: 'Save the generated offer letter (status: not sent)' })
  saveOffer(@Param('id') id: string, @Body() dto: SaveOfferLetterDto, @Req() req: any) {
    return this.service.saveOffer(id, dto, req.user);
  }

  @Post('offer/:id/send')
  @ApiOperation({ summary: 'Email the offer letter with the accept / decline link' })
  sendOffer(@Param('id') id: string, @Body() dto: SendOfferLetterDto, @Req() req: any) {
    return this.service.sendOffer(id, req.user, req, dto.baseUrl);
  }

  @Post('offer/:id/approve-account')
  @ApiOperation({ summary: 'Offer accepted → approve the account (activated on the joining day)' })
  approveAccount(@Param('id') id: string, @Body() dto: ApproveAccountDto, @Req() req: any) {
    return this.service.approveAccount(id, dto, req.user);
  }

  @Post('joining/:id/activate')
  @ApiOperation({ summary: 'Joining day: activate the panel and email company / LMS / CRM credentials' })
  activate(@Param('id') id: string, @Body() dto: ActivateJoiningDto, @Req() req: any) {
    return this.service.activateJoining(id, dto, req.user, req);
  }

  /* promotion & relieving */

  @Post('promotion/:id')
  @ApiOperation({ summary: 'Save a promotion letter to Employee Documents (and email it)' })
  promotion(@Param('id') id: string, @Body() dto: PromotionLetterDto, @Req() req: any) {
    return this.service.promotion(id, dto, req.user);
  }

  @Post('relieving/:exitId')
  @ApiOperation({ summary: 'Save a relieving letter for an approved exit (and email it)' })
  relieving(@Param('exitId') exitId: string, @Body() dto: RelievingLetterDto, @Req() req: any) {
    return this.service.relieving(exitId, dto, req.user);
  }

  @Post('relieving/:exitId/send')
  @ApiOperation({ summary: 'Email the relieving letter again' })
  resendRelieving(@Param('exitId') exitId: string, @Req() req: any) {
    return this.service.resendRelieving(exitId, req.user);
  }
}

/** Candidate's accept / decline page. No login. */
@ApiTags('HR Letters (Public)')
@Controller('offer-letter')
export class OfferLetterPublicController {
  constructor(private readonly service: LettersService) {}

  @Get(':token')
  get(@Param('token') token: string) {
    return this.service.publicOffer(token);
  }

  @Post(':token/respond')
  respond(@Param('token') token: string, @Body() dto: OfferResponseDto) {
    return this.service.respond(token, dto);
  }
}
