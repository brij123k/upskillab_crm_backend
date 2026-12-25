import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { UserData } from './user.data';
import { EmailService } from 'src/common/services/email.service';
import { AppError } from 'src/common/constants/error.constants';
import { Types } from 'mongoose';
import { ToggleDashboardDto } from 'src/dto/user/toggle-dashboard.dto';
import { ProfileLogic } from '../profile/profile.logic';
import { ProfileData } from '../profile/profile.data';
import { ChangeUserDto } from 'src/dto/user/userupdate.dto';
import { User } from 'src/schema/user.schema';
import { RegisterUserDto } from 'src/dto/user/register-user.dto';
import { UserActivityLogic } from '../user-activity/user-activity.logic';
import { SmartfloService } from '../smartflo/smartflo.service';
import { UserLogLogic } from '../user-logs/user-log.logic';
import { UserLogAction, UserLogStatus } from 'src/schema/user-log.schema';
import { AttendanceLogic } from '../attendance/attendance.logic';

@Injectable()
export class UserLogic {
  private async generateUniqueEmployeeId(): Promise<number> {
    let employeeId = 0; // ✅ initialized
    let exists = true;

    while (exists) {
      employeeId = Math.floor(100000 + Math.random() * 900000); // 6-digit

      const user = await this.userData.findByEmployeeId(employeeId);
      exists = !!user;
    }

    return employeeId;
  }
  constructor(
    private readonly userData: UserData,
    private readonly jwtService: JwtService,
    private readonly emailService: EmailService,
    private readonly profileLogic: ProfileLogic,
    private readonly profileData: ProfileData,
    private readonly userActivityLogic: UserActivityLogic,
    private readonly smartfloService: SmartfloService,
    private readonly userLogLogic: UserLogLogic,
    private readonly attendanceLogic: AttendanceLogic,
  ) { }

  private getRequestMeta(req?: any) {
    const forwardedFor = req?.headers?.['x-forwarded-for'];
    const ipAddress =
      (Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor)?.toString()?.split(',')[0]?.trim() ||
      req?.ip ||
      req?.connection?.remoteAddress ||
      req?.socket?.remoteAddress ||
      null;

    return {
      ip: ipAddress,
      device: req?.headers?.['user-agent'] || req?.headers?.['device'] || 'Unknown',
    };
  }

  private async safeLog(payload: any) {
    try {
      await this.userLogLogic.logEvent(payload);
    } catch {
      // Logging must never block auth flow.
    }
  }

  async register(dto: RegisterUserDto) {
    // 1️⃣ Check email
    const exists = await this.userData.findByEmail(dto.email);
    if (exists) {
      AppError.badRequest('Email already exists');
    }

    // 2️⃣ Generate unique employeeId
    const employeeId = await this.generateUniqueEmployeeId();

    // 3️⃣ Save user without a password: the account stays inactive and the CRM
    // password (FirstName@<first 4 phone digits>) is set on joining day.
    const { password: _ignored, ...rest } = dto as any;
    const user = this.userData.create({
      ...rest,
      email: String(dto.email).trim().toLowerCase(),
      employeeId,
      role: new Types.ObjectId(dto.role),
    });

    // No email on creation: login details are sent later with the joining
    // credentials (HR → joining), not when the account is created.

    return user;
  }

  async login(dto: any, req?: any) {
    const requestMeta = this.getRequestMeta(req);
    let user: any = null;

    try {
      user = await this.userData.findByEmailWithRole(dto.email);
      if (!user) {
        throw new UnauthorizedException('User not Exist');
      }
      if (user.isBlocked) {
        throw new UnauthorizedException('User is blocked');
      }

      if (!user.password) {
        throw new UnauthorizedException('Your account is not activated yet – HR will email your login details on joining day');
      }
      const match = await bcrypt.compare(String(dto.password || ''), user.password);
      if (!match) {
        throw new UnauthorizedException('Invalid credentials');
      }

      if (user.status.toLowerCase() !== 'active') {
        throw new UnauthorizedException('Your Account is not Active');
      }

      if (!user.isDashboardEnabled) {
        throw new UnauthorizedException("You don't have Dashboard Access");
      }

      // ✅ Update last login
      await this.userData.update(user._id, {
        lastLoginAt: new Date(),
      });
      await this.userActivityLogic.log({
        userId: user._id.toString(),
        action: 'USER_LOGIN',
        referenceType: 'Login',
        meta: { LoginAt: new Date() },
      });
      await this.attendanceLogic.recordLogin(user._id.toString(), new Date());

      const role = user.role as any;

      // 1️⃣ Role permissions
      let finalPermissions: {
        module: string;
        actions: string[];
      }[] = role?.permissions || [];

      // 2️⃣ Profile extra permissions (optional)
      const profile = await this.profileData.findByUserId(user._id.toString());

      if (profile?.extraAccessControls?.length) {
        for (const extra of profile.extraAccessControls) {
          const existing = finalPermissions.find(
            (p) => p.module === extra.module,
          );

          if (existing) {
            existing.actions = Array.from(
              new Set([...existing.actions, ...extra.actions]),
            );
          } else {
            finalPermissions.push({
              module: extra.module,
              actions: [...extra.actions],
            });
          }
        }
      }

      // 3️⃣ Super Admin → allow everything
      if (role?.isSuperAdmin) {
        finalPermissions = [{ module: '*', actions: ['*'] }];
      }

      /* -------------------------------------------------
         🔐 JWT PAYLOAD
      --------------------------------------------------*/
      const payload = {
        userId: user._id,
        name: user.name,
        number: user.number,
        email: user.email,
        roleId: role._id,
        roleRealName: role.name,
        roleLevel: role.level ?? 1,
        roleName: (role.name === 'Admin' || role.name === 'hr')
          ? role.name
          : 'bd',
        isSuperAdmin: role.isSuperAdmin,
        permissions: finalPermissions,
        status: user.status,
        isDashboardEnabled: user.isDashboardEnabled,
      };

      const access_token = this.jwtService.sign(payload);

      await this.safeLog({
        userId: user._id.toString(),
        ip: requestMeta.ip,
        device: requestMeta.device,
        action: UserLogAction.LOGIN,
        status: UserLogStatus.SUCCESS,
        log: 'User logged in successfully',
        meta: {
          email: user.email,
        },
      });

      return {
        access_token,
        user: {
          id: user._id,
          name: user.name,
          email: user.email,
          number: user.number,
          status: user.status,
          role: {
            id: role._id,
            name: (role.name === 'Admin' || role.name === 'hr')
              ? role.name
              : 'bd',
            roleRealName: role.name,
            level: role.level ?? 1,
            isSuperAdmin: role.isSuperAdmin,
          },
          CallerIds: user.CallerIds,
          IVREnabled: user.IVREnabled,
          permissions: finalPermissions,
          isBlocked: user.isBlocked,
          lastLoginAt: user.lastLoginAt,
          isDashboardEnabled: user.isDashboardEnabled,
          createdAt: user.createdAt,
        },
      };
    } catch (error: any) {
      await this.safeLog({
        userId: user?._id?.toString(),
        ip: requestMeta.ip,
        device: requestMeta.device,
        action: UserLogAction.LOGIN,
        status: UserLogStatus.FAILED,
        log: 'User login failed',
        reason: error?.message || 'Login failed',
        meta: {
          email: dto.email,
        },
      });
      throw error;
    }
  }

  async logout(user: any, req?: any) {
    const requestMeta = this.getRequestMeta(req);
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
    const token = typeof authHeader === 'string' ? authHeader.split(' ')[1] : null;

    try {
      const decoded: any = token ? this.jwtService.verify(token) : null;
      const userId = user?.userId?.toString() || decoded?.userId?.toString();

      if (!userId) {
        throw new UnauthorizedException('Invalid logout token');
      }

      await this.userActivityLogic.log({
        userId,
        action: 'USER_Logout',
        referenceType: 'Logout',
        meta: {
          logoutAt: new Date()
        },
      });
      // await this.attendanceLogic.recordLogout(userId, new Date());
      await this.safeLog({
        userId,
        ip: requestMeta.ip,
        device: requestMeta.device,
        action: UserLogAction.LOGOUT,
        status: UserLogStatus.SUCCESS,
        log: 'User logged out successfully',
        meta: {
          logoutAt: new Date(),
        },
      });
      return { success: true, message: "Logged Out Successfully" }
    } catch (error: any) {
      await this.safeLog({
        userId: user?.userId?.toString(),
        ip: requestMeta.ip,
        device: requestMeta.device,
        action: UserLogAction.LOGOUT,
        status: UserLogStatus.FAILED,
        log: 'User logout failed',
        reason: error?.message || 'Logout failed',
      });
      throw new UnauthorizedException(error?.message || 'Logout failed');
    }
  }

  async sendOtp(email: string) {
    const user = await this.userData.findByEmail(email);
    if (!user) throw new BadRequestException('User not found');

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    await this.userData.update(user._id, {
      otp,
      otpExpiry: new Date(Date.now() + 5 * 60 * 1000),
    });
    await this.emailService.sendOtpEmail(user.email, otp);
    // 🔥 integrate mail service here
    return { message: 'OTP sent to email' };
  }

  async verifyOtp(email: string, otp: string) {
    const user = await this.userData.findByEmail(email);
    if (!user || user.otp !== otp || user.otpExpiry < new Date()) {
      throw new BadRequestException('Invalid or expired OTP');
    }
    return { valid: true };
  }

  async resetPassword(email: string, otp: string, newPassword: string, req?: any) {
    const requestMeta = this.getRequestMeta(req);
    let user: any = null;

    try {
      user = await this.userData.findByEmail(email);
      if (!user || user.otp !== otp) {
        throw new BadRequestException('Invalid OTP');
      }

      if (user.otpExpiry && user.otpExpiry < new Date()) {
        throw new BadRequestException('OTP expired');
      }

      const hashed = await bcrypt.hash(newPassword, 10);
      await this.userData.update(user._id, {
        password: hashed,
        otp: null,
        otpExpiry: null,
      });

      await this.safeLog({
        userId: user._id.toString(),
        ip: requestMeta.ip,
        device: requestMeta.device,
        action: UserLogAction.RESET_PASSWORD,
        status: UserLogStatus.SUCCESS,
        log: 'Password reset successfully',
        meta: {
          email: user.email,
        },
      });

      return { message: 'Password updated successfully' };
    } catch (error: any) {
      await this.safeLog({
        userId: user?._id?.toString(),
        ip: requestMeta.ip,
        device: requestMeta.device,
        action: UserLogAction.RESET_PASSWORD,
        status: UserLogStatus.FAILED,
        log: 'Password reset failed',
        reason: error?.message || 'Password reset failed',
        meta: {
          email,
        },
      });
      throw error;
    }
  }
  private isAdminActor(actor: any) {
    return (
      actor?.roleName?.toLowerCase() === 'admin' ||
      actor?.role?.name?.toLowerCase() === 'admin' ||
      actor?.isSuperAdmin === true
    );
  }

  /**
   * Admin can manage everyone. A bd user can manage users in their own
   * hierarchy, plus freshly created users that are not yet assigned to
   * any department / reporting senior (so they can complete onboarding).
   */
  private actorHas(actor: any, module: string, action: string) {
    const perms: { module: string; actions: string[] }[] = actor?.permissions || [];
    return perms.some(
      (p) =>
        (p.module === '*' || p.module === module) &&
        Array.isArray(p.actions) &&
        (p.actions.includes('*') || p.actions.includes(action)),
    );
  }

  /**
   * "HR All Users" (`user:all_users`): the user permissions the actor has
   * (create / view / update / status / block / onboarding …) apply to every
   * user in the company. Without it they apply only to the actor's own team
   * (everyone below them in the reporting tree). Admins always have it.
   */
  hasFullUserAccess(actor: any) {
    if (!actor) return false;
    if (this.isAdminActor(actor)) return true;
    return this.actorHas(actor, 'user', 'all_users');
  }

  /** Admin, or a role granted `user:onboarding` (e.g. HR). Scope still comes from hasFullUserAccess. */
  canManageOnboarding(actor: any) {
    if (!actor) return false;
    return this.isAdminActor(actor) || this.actorHas(actor, 'user', 'onboarding');
  }

  /** Status / block changes: never on yourself (unless admin), and only inside the actor's scope. */
  async assertCanChangeUser(actor: any, targetUserId: string, action: string) {
    if (!this.isAdminActor(actor) && !this.actorHas(actor, 'user', action)) {
      throw new ForbiddenException(`Access denied for user:${action}`);
    }
    if (!Types.ObjectId.isValid(targetUserId)) {
      throw new BadRequestException('Invalid user id');
    }
    const actorId = (actor?._id || actor?.userId)?.toString();
    if (!this.isAdminActor(actor) && actorId === targetUserId) {
      throw new ForbiddenException('You cannot change your own account');
    }
    await this.assertCanManageUser(actor, targetUserId);
  }

  /** User list for the Users page: whole company for full-access actors, team otherwise. */
  async getManageableUsers(actor: any, status?: string | string[]) {
    if (this.hasFullUserAccess(actor)) return this.userData.getAllUsers(status);
    return this.getUsersUnder(actor, status);
  }

  async assertCanManageUser(actor: any, targetUserId: string) {
    if (!actor || this.hasFullUserAccess(actor)) return;

    const actorId = (actor._id || actor.userId)?.toString();
    if (actorId === targetUserId) return;

    const targetProfile = await this.profileData.findByUserId(targetUserId);
    if (!targetProfile || (!targetProfile.departmentId && !targetProfile.reportingSeniorId)) {
      return;
    }

    const visible = await this.getUsersUnder(actor, 'all').catch(() => []);
    const allowed = (visible as any[]).some(
      (u) => u?._id?.toString() === targetUserId,
    );
    if (!allowed) {
      throw new ForbiddenException('You can only manage users in your team');
    }
  }

  async changeStatus(userId: string, status: string) {
    const user = await this.userData.updateStatus(userId, status);
    if (!user) {
      throw new BadRequestException('User not found');
    }

    return {
      message: 'User status updated successfully',
      user,
    };
  }

  async toggleBlock(userId: string) {
    const user = await this.userData.findById(userId);
    if (!user) {
      throw new BadRequestException('User not found');
    }

    const updatedUser = await this.userData.toggleBlock(
      userId,
      !user.isBlocked,
    );
    if (!updatedUser) {
      return AppError.badRequest('Faild to Block')
    }

    return {
      message: `User ${updatedUser.isBlocked ? 'blocked' : 'unblocked'} successfully`,
      user: updatedUser,
    };
  }

  async toggleDashboard(
    userId: string,
    dto: ToggleDashboardDto,
    actor?: any,
  ) {
    await this.assertCanManageUser(actor, userId);

    const user = await this.userData.findById(userId);
    if (!user) {
      throw new BadRequestException('User not found');
    }

    // If already enabled → block duplicate profile creation
    if (user.isDashboardEnabled) {
      throw new BadRequestException(
        'Dashboard already enabled for this user',
      );
    }

    // 1️⃣ Enable dashboard
    const updatedUser = await this.userData.update(userId, {
      isDashboardEnabled: true,
    });
    const poolIds = dto.poolIds?.length
      ? dto.poolIds.map((id) => new Types.ObjectId(id))
      : [];
    // 2️⃣ Create profile with admin-provided data.
    // The employee may already have a profile from the onboarding link –
    // in that case merge admin data into it instead of creating a duplicate.
    const profilePayload: any = {
      userId,
      departmentId: dto.departmentId ? new Types.ObjectId(dto.departmentId) : undefined,
      reportingSeniorId: dto.reportingSeniorId ? new Types.ObjectId(dto.reportingSeniorId) : undefined,
      education: dto.education,
      salary: dto.salary,
      extraAccessControls: dto.extraAccessControls,
      profileImage: dto.profileImage,
      address: dto.address,
      currentAddress: (dto as any).currentAddress,
      bankDetails: dto.bankDetails,
      educationalDetails: dto.educationalDetails,
      documents: dto.documents,
      personalDetails: dto.personalDetails,
      poolIds,
    };
    Object.keys(profilePayload).forEach(
      (key) => profilePayload[key] === undefined && delete profilePayload[key],
    );

    const existingProfile = await this.profileData.findByUserId(userId);
    if (existingProfile) {
      // keep employee-entered values when admin left a section empty
      for (const key of ['address', 'currentAddress', 'bankDetails', 'documents', 'personalDetails']) {
        if (profilePayload[key] && !Object.values(profilePayload[key]).some((v: any) => (Array.isArray(v) ? v.length : v))) {
          delete profilePayload[key];
        }
      }
      if (Array.isArray(profilePayload.educationalDetails) && !profilePayload.educationalDetails.length) {
        delete profilePayload.educationalDetails;
      }
      if (!profilePayload.profileImage) delete profilePayload.profileImage;
      if (!profilePayload.education) delete profilePayload.education;
      delete profilePayload.userId;
      await this.profileData.updateByUserId(userId, profilePayload);
    } else {
      await this.profileLogic.createProfile(profilePayload);
    }
    await this.emailService.dashboardUpdate(user.email, user.employeeId);
    return {
      message: 'Dashboard enabled and profile created successfully',
      user: updatedUser,
    };
  }

  async getAllUsersWithProfile(user: any, status?: string | string[], includeAdmins = false) {
    if (this.hasFullUserAccess(user)) {
      // Admins are left out everywhere except where asked (Lead Management "Owner of").
      const users = await this.userData.getAllUsers(status, includeAdmins);

      const userIds = users.map((u) => u._id);

      const profiles =
        await this.profileLogic.getProfilesByUserIds(userIds);

      const profileMap = new Map(
        profiles.map((p) => [p.userId.toString(), p]),
      );

      return users.map((user) => ({
        ...user,
        profile: profileMap.get(user._id.toString()) || null,
      }));
    }
    const users = await this.getUsersUnder(user, status);
    const userIds = users.map((u) => u._id);

    const profiles =
      await this.profileLogic.getProfilesByUserIds(userIds);

    const profileMap = new Map(
      profiles.map((p) => [p.userId.toString(), p]),
    );

    const res = users.map((user) => ({
      ...user,
      profile: profileMap.get(user._id.toString()) || null,
    }));
    return res;
  }

  async updateUserAndProfile(
    userId: string,
    dto: ChangeUserDto,
    actor?: any,
  ) {
    await this.assertCanManageUser(actor, userId);
    const user = await this.userData.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const userUpdatePayload: any = {};

    if (dto.name) userUpdatePayload.name = dto.name;
    if (dto.email) userUpdatePayload.email = dto.email;
    if (dto.number) userUpdatePayload.number = dto.number;
    if (dto.role) userUpdatePayload.role = dto.role;

    let updatedUser: User | null = user;
    if (Object.keys(userUpdatePayload).length) {
      updatedUser = await this.userData.update(
        userId,
        userUpdatePayload,
      );
    }

    /* -----------------------------
       2️⃣ UPDATE / CREATE PROFILE
    ------------------------------*/
    const profilePayload: any = {};

    if (dto.departmentId)
      profilePayload.departmentId = new Types.ObjectId(dto.departmentId);
    if (dto.reportingSeniorId) {
      await this.profileLogic.assertNoReportingLoop(userId, dto.reportingSeniorId);
      profilePayload.reportingSeniorId = new Types.ObjectId(dto.reportingSeniorId);
    }
    if (dto.education)
      profilePayload.education = dto.education;
    if (dto.salary)
      profilePayload.salary = dto.salary;
    if (dto.profileImage)
      profilePayload.profileImage = dto.profileImage;
    if (dto.extraAccessControls)
      profilePayload.extraAccessControls =
        dto.extraAccessControls;
    if (dto.poolIds) {
      const poolIds = dto.poolIds?.length
        ? dto.poolIds.map((id) => new Types.ObjectId(id))
        : [];
      profilePayload.poolIds = poolIds
    }
    if (dto.address)
      profilePayload.address = dto.address;

    if (dto.currentAddress)
      profilePayload.currentAddress = dto.currentAddress;

    if (dto.bankDetails)
      profilePayload.bankDetails = dto.bankDetails;

    if (dto.educationalDetails)
      profilePayload.educationalDetails = dto.educationalDetails;

    if (dto.documents)
      profilePayload.documents = dto.documents;

    if (dto.personalDetails)
      profilePayload.personalDetails = dto.personalDetails;

    let profile = await this.profileData.findByUserId(
      userId,
    );

    if (Object.keys(profilePayload).length) {
      if (profile) {
        profile = await this.profileData.updateByUserId(
          userId,
          profilePayload,
        );
      } else {
        profile = await this.profileData.create({
          userId,
          ...profilePayload,
        });
      }
    }
    return {
      message: 'User and profile updated successfully',
      user: updatedUser,
      profile,
    };
  }

  // async addIVRUser()


  async getUsersUnder(user: any, status: string | string[] = 'active',) {
    if (
  user?.roleName?.toLowerCase() === 'admin' ||
  user?.role?.name?.toLowerCase() === 'admin'
) {
      return this.userData.getAllUsers(status);
    }
    const userId = user._id || user.userId;
    // 1️⃣ Get profile of requested user
    const profile = await this.profileData.findByUserId(userId);
    if (!profile || !profile.departmentId) {
      throw new NotFoundException(
        'Profile or department not found',
      );
    }

    // 2️⃣ Get all subordinate profiles
    const subordinates =
      await this.userData.findAllSubordinates(
        userId,
        profile?.departmentId.toString(),
      );
    if (!subordinates.length) return [];

    // 3️⃣ Extract userIds
    const userIds = subordinates.map((p) =>
      p.userId.toString(),
    );
    userIds.push(userId);

    const uniqueUserIds = [...new Set(userIds)];
    // 4️⃣ Fetch user details
    const users = await this.userData.findByIds(uniqueUserIds, status);
    return users;
  }

async getDirectUsersUnder(
  user: any,
  status: string | string[] = 'active',
) {
  if (
    user?.roleName?.toLowerCase() === 'admin' ||
    user?.role?.name?.toLowerCase() === 'admin'
  ) {
    return this.userData.getAllUsers(status);
  }

  const userId = user._id || user.userId;

  // Get current user's profile
  const profile = await this.profileData.findByUserId(userId);

  if (!profile) {
    throw new NotFoundException('Profile not found');
  }

  // Find ONLY direct employees
  const directSubordinates =
    await this.userData.findDirectSubordinates(
      userId,
      profile.departmentId?.toString(),
    );

  if (!directSubordinates.length) {
    return [];
  }

  // Extract direct employee IDs
  const userIds = directSubordinates.map((p) =>
    p.userId.toString(),
  );

  // Get user details with status filtering
  return this.userData.findByIds(userIds, status);
}

  async getUsersAbove(userId: string, status?: string | string[]) {
    if (!userId) {
      throw new BadRequestException('userId is required');
    }

    const seniors: any[] = [];
    const visited = new Set<string>();
    let currentProfile = await this.profileData.findByUserId(userId);

    while (currentProfile?.reportingSeniorId) {
      const seniorId = currentProfile.reportingSeniorId.toString();
      if (!seniorId || visited.has(seniorId)) break;
      visited.add(seniorId);
      seniors.push(seniorId);
      currentProfile = await this.profileData.findByUserId(seniorId);
      if (!currentProfile) break;
    }

    if (!seniors.length) return [];

    const uniqueSeniorIds = [...new Set(seniors)];
    const seniorUsers = await this.userData.findByIds(uniqueSeniorIds, status);
    const profileMap = new Map(
      (await this.profileLogic.getProfilesByUserIds(uniqueSeniorIds)).map((p) => [p.userId.toString(), p]),
    );

    return seniorUsers.map((senior) => ({
      ...senior,
      profile: profileMap.get(senior._id.toString()) || null,
    }));
  }

  async getLastActivities(user: any, limitParam?: string) {
    const limitValue = Number.parseInt(limitParam ?? '5', 10);
    const limit = Number.isFinite(limitValue) && limitValue > 0
      ? Math.min(limitValue, 20)
      : 5;

    const isAdmin = user?.roleName?.toLowerCase() === 'admin';
    let userIds: string[] | undefined;

    if (!isAdmin) {
      const visibleUsers = await this.getUsersUnder(user);
      userIds = visibleUsers
        .map((item: any) => item?._id?.toString())
        .filter(Boolean);

      const currentUserId = user?._id?.toString() || user?.userId?.toString();
      if (currentUserId && !userIds.includes(currentUserId)) {
        userIds.push(currentUserId);
      }
    }

    const activities = await this.userActivityLogic.getRecentByUserIds(userIds, limit);

    return activities.map((activity: any) => ({
      ...activity,
      userName: activity?.userId?.name || 'Unknown',
      userEmployeeId: activity?.userId?.employeeId || null,
    }));
  }

  async findbyEmpId(empId: number) {
    return this.userData.findbyEmpId(empId)
  }
  async findById(id: string) {
    return this.userData.findById(id);
  }
  async getUserByDepartmentId(departmentId: string, status?: string | string[]) {
    return this.profileData.getBydepId(departmentId, status)
  }

  async createIVRUser(dto: any) {
    const user = await this.smartfloService.createIVRUser({
      name: dto.name,
      phone: dto.phone,
      email: dto.email,
      login_id: dto.login_id,
      password: dto.password,
      caller_ids: dto.caller_ids
    });
    const created: any = user;
    const smartfloUserId = created?.data?.id ?? created?.id ?? created?.user_id ?? created?.data?.user_id;
    let ivrCallerNumber: string | undefined;
    try {
      const firstId = Array.isArray(dto.caller_ids) ? dto.caller_ids[0] : undefined;
      if (firstId != null) {
        const numbers = await this.smartfloService.getCallerIds();
        ivrCallerNumber = numbers.find((n: any) => String(n.id) === String(firstId))?.value;
      }
    } catch {
      // Calling still works with the account default if the lookup fails.
    }
    await this.userData.update(new Types.ObjectId(dto.UserId), {
      IVREnabled: true,
      CallerIds: dto.caller_ids,
      ...(smartfloUserId != null ? { smartfloUserId: String(smartfloUserId) } : {}),
      ...(ivrCallerNumber ? { ivrCallerNumber } : {}),
    } as any)
    return user
  }


}
