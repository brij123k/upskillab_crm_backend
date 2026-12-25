import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Profile } from 'src/schema/profile.schema';
import { Role } from 'src/schema/role.schema';
import { User } from 'src/schema/user.schema';
export class UserData {
  constructor(
    @InjectModel(Role.name)
    private readonly roleModel: Model<Role>,

     @InjectModel(User.name)
    private readonly userModel: Model<User>,

    @InjectModel(Profile.name)
    private readonly profileModel: Model<Profile>,
  ) {}

  create(data: any) {
    return this.userModel.create(data);
  }

  private buildStatusFilter(status?: string | string[]) {
    if (!status || status === 'all') {
      return null;
    }

    if (Array.isArray(status)) {
      return { $in: status };
    }

    const statusList = status
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    if (!statusList.length) {
      return { $in: ['active'] };
    }

    return { $in: statusList };
  }

  private applyStatusFilter(query: any, status?: string | string[]) {
    const statusFilter = this.buildStatusFilter(status);
    if (statusFilter) {
      query.status = statusFilter;
    }
    return query;
  }

  /** Case-insensitive exact email match (emails are typed by hand at login). */
  private emailQuery(email: string) {
    const e = String(email || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { email: { $regex: `^${e}$`, $options: 'i' } };
  }
  findByEmail(email: string) {
    return this.userModel.findOne(this.emailQuery(email)).populate('role');
  }
  findByEmailWithRole(email: string) {
  return this.userModel
    .findOne(this.emailQuery(email))
    .populate('role');
}
  findById(id: string) {
  return this.userModel.findById(id).populate('role');
}
async findbyEmpId(employeeId: number) {
  return this.userModel.aggregate([
    {
      $addFields: {
        employeeIdStr: { $toString: '$employeeId' },
      },
    },
    {
      $match: {
        employeeIdStr: {
          $regex: employeeId.toString(),
        },
      },
    },
    {
      $project: {
        _id: 1,
      },
    },
  ]);
}


findByIds(userIds: string[], status?: string | string[]) {
  const query: any = { _id: { $in: userIds } };
  this.applyStatusFilter(query, status);

  return this.userModel
    .find(
      query,
      { name: 1, email: 1, number: 1, role: 1, employeeId: 1 },
    )
    .select(
        'name email number employeeId status isBlocked isDashboardEnabled IVREnabled role lastLoginAt onboarding.status onboarding.linkActive onboarding.sharedAt onboarding.submittedAt onboarding.approvedAt onboarding.submissionCount onboarding.correctionNote offerLetter.status offerLetter.number offerLetter.joiningDate offerLetter.sentAt offerLetter.respondedAt offerLetter.declineReason joining.status joining.joinedOn createdAt updatedAt',
      )
    .populate({
        path: 'role',
        select: 'name level isSuperAdmin permissions',
      })
    .lean();
}
findUserDepartmentById(id: string) {
  return this.userModel
    .findById(id)
    .select('departmentId');
}

async findByEmployeeId(employeeId: number) {
  return this.userModel.findOne({ employeeId });
}

  update(id: any, data: any) {
    return this.userModel.findByIdAndUpdate(id, data, { new: true });
  }

  updateStatus(userId: string, status: string) {
  return this.userModel.findByIdAndUpdate(
    userId,
    { status },
    { new: true },
  );
}

toggleBlock(userId: string, isBlocked: boolean) {
  return this.userModel.findByIdAndUpdate(
    userId,
    { isBlocked },
    { new: true },
  );
}

  async getAllUsers(status?: string | string[], includeAdmins = false) {
  const query: any = {};

  this.applyStatusFilter(query, status);

  // Get Admin role(s)
  const adminRoles = await this.roleModel
    .find({isSuperAdmin: true})
    .select('_id')
    .lean();
  const adminRoleIds = adminRoles.map(
    (role) => role._id.toString(),
  );

  // Exclude Admin / Super Admin users (unless the caller asks for them)
  if (adminRoleIds.length && !includeAdmins) {
    query.role = {
      $nin: adminRoleIds,
    };
  }

  return this.userModel
    .find(query)
    .select(
      'name email number employeeId status isBlocked isDashboardEnabled IVREnabled role lastLoginAt onboarding.status onboarding.linkActive onboarding.sharedAt onboarding.submittedAt onboarding.approvedAt onboarding.submissionCount onboarding.correctionNote offerLetter.status offerLetter.number offerLetter.joiningDate offerLetter.sentAt offerLetter.respondedAt offerLetter.declineReason joining.status joining.joinedOn createdAt updatedAt',
    )
    .populate({
      path: 'role',
      select: 'name level isSuperAdmin permissions',
    })
    .lean();
}

  /**
   * Everyone under a senior (same department), level by level: one query per
   * level, not per person. A reporting loop (A -> B -> A) used to make this run
   * forever; people already visited (and the senior) are skipped now.
   */
  async findAllSubordinates(
  seniorUserId: string,
  departmentId: string,
) {
  const result: any[] = [];
  const visited = new Set<string>([String(seniorUserId)]);
  let level: string[] = [String(seniorUserId)];
  for (let depth = 0; level.length && depth < 50; depth++) {
    const juniors = await this.profileModel.find({
      reportingSeniorId: { $in: level.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id)) },
      departmentId: new Types.ObjectId(departmentId),
    });
    const next: string[] = [];
    for (const junior of juniors) {
      const id = junior.userId?.toString();
      if (!id || visited.has(id)) continue; // loop in the reporting chain / duplicate profile
      visited.add(id);
      result.push(junior);
      next.push(id);
    }
    level = next;
  }
  return result;
}

async findDirectSubordinates(seniorUserId: string, departmentId?: string) {
  const query: any = {
    reportingSeniorId: new Types.ObjectId(seniorUserId),
  };

  if (departmentId) {
    query.departmentId = new Types.ObjectId(departmentId);
  }

  return this.profileModel.find(query);
}

}
