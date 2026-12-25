import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserLogic } from './user.logic';
import {RegisterUserDto} from 'src/dto/user/register-user.dto';
import { LoginDto } from 'src/dto/user/login.dto';
import { ForgetPasswordDto } from 'src/dto/user/forget-password.dto';
import { VerifyOtpDto } from 'src/dto/user/verify-otp.dto';
import { ResetPasswordDto } from 'src/dto/user/reset-password.dto';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { RoleGuard } from 'src/common/guards/role.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import { ChangeStatusDto } from 'src/dto/user/change-status.dto';
import { ToggleDashboardDto } from 'src/dto/user/toggle-dashboard.dto';
import { RequirePermission } from 'src/common/decorators/permission.decorator';
import { PERMISSIONS } from 'src/common/constants/permissions.constant';
import { PermissionGuard } from 'src/common/guards/permission.guard';
import { ChangeUserDto } from 'src/dto/user/userupdate.dto';

@ApiTags('Users')
@Controller('users')
export class UserController {
  constructor(private readonly logic: UserLogic) {}

  @UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
  @Roles('Admin', 'bd', 'hr')
  @RequirePermission(
    PERMISSIONS.USER.MODULE,
    PERMISSIONS.USER.ACTIONS.CREATE,
  )
  @Post('register')
  register(@Body() dto: RegisterUserDto) {
    return this.logic.register(dto);
  }

  @Post('login')
  login(@Body() dto: LoginDto, @Req() req: any) {
    return this.logic.login(dto, req);
  }

  @Post('forget-password')
  forget(@Body() dto: ForgetPasswordDto) {
    return this.logic.sendOtp(dto.email);
  }

  @Post('verify-otp')
  verify(@Body() dto: VerifyOtpDto) {
    return this.logic.verifyOtp(dto.email, dto.otp);
  }

  @Post('reset-password')
  reset(@Body() dto: ResetPasswordDto, @Req() req: any) {
    return this.logic.resetPassword(dto.email, dto.otp, dto.newPassword, req);
  }

  @Post('Logout')
  logout(@Req() req:any) {
    return this.logic.logout(req.user, req);
  }

@UseGuards(JwtAuthGuard, RoleGuard)
@Roles('Admin', 'bd', 'hr')
@Patch(':id/status')
@ApiOperation({ summary: 'Change user status (own team, or everyone with user:all_users)' })
async changeStatus(
  @Param('id') userId: string,
  @Body() dto: ChangeStatusDto,
  @Req() req: any,
) {
  await this.logic.assertCanChangeUser(req.user, userId, PERMISSIONS.USER.ACTIONS.STATUS);
  return this.logic.changeStatus(userId, dto.status);
}

@UseGuards(JwtAuthGuard, RoleGuard)
@Roles('Admin', 'bd', 'hr')
@Patch(':id/toggle-block')
@ApiOperation({ summary: 'Block / Unblock user (own team, or everyone with user:all_users)' })
async toggleBlock(@Param('id') userId: string, @Req() req: any) {
  await this.logic.assertCanChangeUser(req.user, userId, PERMISSIONS.USER.ACTIONS.BLOCK);
  return this.logic.toggleBlock(userId);
}


@UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd', 'hr')
@RequirePermission(
  PERMISSIONS.USER.MODULE,
  PERMISSIONS.USER.ACTIONS.UPDATE,
)
@Patch(':id/toggle-dashboard')
@ApiOperation({
  summary: 'Admin enables dashboard & creates profile',
})
toggleDashboard(
  @Param('id') userId: string,
  @Body() dto: ToggleDashboardDto,
  @Req() req: any,
) {
  return this.logic.toggleDashboard(userId, dto, req.user);
}

@UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd', 'hr')
@RequirePermission(
  PERMISSIONS.USER.MODULE,
  PERMISSIONS.USER.ACTIONS.READ,
)
@Get()
@ApiOperation({
  summary:"get all user detail"
})
getAllUsers(@Req() req:any){
  console.log(req.query)
return this.logic.getManageableUsers(req.user, req.query?.status)
}


@UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd', 'hr')
@RequirePermission(
PERMISSIONS.USER.MODULE,
PERMISSIONS.USER.ACTIONS.READ,
)
@Get('profile')
@ApiOperation({
summary:"get all user detail by Profile. includeAdmins=true also lists admin users (Lead Management 'Owner of' filter; only for users with full user access)"
})
getAllUsersProfile(@Req() req:any){
return this.logic.getAllUsersWithProfile(req.user, req.query?.status, String(req.query?.includeAdmins) === 'true')
}

@UseGuards(JwtAuthGuard)
@Get('seniors/me')
@ApiOperation({
  summary: 'Get all seniors above current user',
})
getMySeniors(@Req() req: any) {
  return this.logic.getUsersAbove(req.user.userId, req.query?.status);
}

@UseGuards(JwtAuthGuard)
@Get('seniors/:userId')
@ApiOperation({
  summary: 'Get all seniors above any user',
})
getUserSeniors(@Param('userId') userId: string, @Req() req: any) {
  return this.logic.getUsersAbove(userId, req.query?.status);
}

@UseGuards(JwtAuthGuard)
@Get('last-activities')
@ApiOperation({
  summary: 'Get the latest activities for the current user scope',
})
getLastActivities(@Req() req: any, @Query('limit') limit?: string) {
  return this.logic.getLastActivities(req.user, limit);
}



@UseGuards(JwtAuthGuard, RoleGuard, PermissionGuard)
@Roles('Admin', 'bd', 'hr')
@RequirePermission(
PERMISSIONS.USER.MODULE,
PERMISSIONS.USER.ACTIONS.UPDATE,
)
@Patch('user/:id')
@ApiOperation({
summary:"update any User"
})
UpdateUser(
@Param('id') userId: string,
@Body() dto: ChangeUserDto,
@Req() req: any,
){
return this.logic.updateUserAndProfile(userId,dto, req.user)
}


// @Get(':userId')
  // @ApiOperation({
  //   summary: 'Get all users under given userId',
  // })
  // getUsersUnder(@Param('userId') userId: string) {
  //   return this.logic.getUsersUnder(userId);
  // }
  @Get(':departmentId')
  @ApiOperation({
    summary:'Get all users under this department'
  })
  getUserbyDepartmentId(@Param('departmentId') departmentId:string, @Req() req:any){
    return this.logic.getUserByDepartmentId(departmentId, req.query?.status)
  }


@UseGuards(JwtAuthGuard, RoleGuard)
@Roles('Admin')
@Post('IVR')
createIVRUser(@Body() dto:any){
  return this.logic.createIVRUser(dto)
}
}
