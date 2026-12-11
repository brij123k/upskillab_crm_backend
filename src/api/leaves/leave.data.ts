import { parseDay } from 'src/common/utils/filter.util';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { LeaveRequest, LeaveStatus, LeaveType } from 'src/schema/leave.schema';

export type LeaveScope = { userIds: string[]; approverId?: string; excludeUserId?: string };

export class LeaveData {
  constructor(
    @InjectModel(LeaveRequest.name)
    private readonly model: Model<LeaveRequest>,
  ) {}

  create(data: any) {
    return this.model.create(data);
  }

  createMany(data: any[]) {
    return this.model.insertMany(data);
  }

  findById(id: string) {
    return this.model
      .findById(id)
      .populate('userId', 'name email employeeId role')
      .populate('createdBy', 'name email employeeId role')
      .populate('reportToUserId', 'name email employeeId role')
      .populate('reportToUserIds', 'name email employeeId role')
      .populate('approvedBy', 'name email employeeId role');
  }

  findByUserAndId(userId: string, id: string) {
    return this.model
      .findOne({ _id: id, userId: new Types.ObjectId(userId) })
      .populate('userId', 'name email employeeId role')
      .populate('createdBy', 'name email employeeId role')
      .populate('reportToUserId', 'name email employeeId role')
      .populate('reportToUserIds', 'name email employeeId role')
      .populate('approvedBy', 'name email employeeId role');
  }

  findByApproverAndId(approverId: string, id: string) {
    return this.model
      .findOne({
        _id: id,
        $or: [
          { reportToUserId: new Types.ObjectId(approverId) },
          { reportToUserIds: new Types.ObjectId(approverId) },
        ],
      })
      .populate('userId', 'name email employeeId role')
      .populate('createdBy', 'name email employeeId role')
      .populate('reportToUserId', 'name email employeeId role')
      .populate('reportToUserIds', 'name email employeeId role')
      .populate('approvedBy', 'name email employeeId role');
  }

  update(id: string, data: any) {
    return this.model
      .findByIdAndUpdate(id, data, { new: true, runValidators: true })
      .populate('userId', 'name email employeeId role')
      .populate('createdBy', 'name email employeeId role')
      .populate('reportToUserId', 'name email employeeId role')
      .populate('reportToUserIds', 'name email employeeId role')
      .populate('approvedBy', 'name email employeeId role');
  }

  delete(id: string) {
    return this.model.findByIdAndDelete(id);
  }

  async findAll(filters: any = {}) {
    const query: any = {};

    if (filters.userId) query.userId = new Types.ObjectId(filters.userId);
    if (filters.reportToUserId) {
      query.$or = [
        ...(query.$or || []),
        { reportToUserId: new Types.ObjectId(filters.reportToUserId) },
        { reportToUserIds: new Types.ObjectId(filters.reportToUserId) },
      ];
    }
    if (filters.createdBy) query.createdBy = new Types.ObjectId(filters.createdBy);
    // Viewer scope (set by the service, never from the query string): leaves of
    // these users, or old leaves that named the viewer as approver.
    if (filters.__scope) {
      const scope = filters.__scope as LeaveScope;
      query.$and = [...(query.$and || []), this.scopeQuery(scope)];
    }
    if (filters.status) query.status = filters.status;
    if (filters.leaveType) query.leaveType = filters.leaveType;

    if (filters.fromDate || filters.toDate) {
      const from = parseDay(filters.fromDate) || new Date(1970, 0, 1);
      const to = parseDay(filters.toDate) || new Date(2999, 11, 31);
      from.setHours(0, 0, 0, 0);
      to.setHours(23, 59, 59, 999);
      // AND with any existing $or (e.g. reportTo scope) instead of overwriting it
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { leaveFrom: { $lte: to }, leaveTo: { $gte: from } },
            { leaveDate: { $gte: from, $lte: to } },
          ],
        },
      ];
    }

    const page = Number(filters.page) || 1;
    const limit = Number(filters.limit) || 10;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.model
        .find(query)
        .populate({
  path: 'userId',
  select: 'name email employeeId role',
  populate: {
    path: 'role',
    select: 'name',
  },
})
        .populate('createdBy', 'name email employeeId role')
        .populate('reportToUserId', 'name email employeeId role')
        .populate('reportToUserIds', 'name email employeeId role')
        .populate('approvedBy', 'name email employeeId role')
        .sort({ leaveDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit),
      this.model.countDocuments(query),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  private scopeQuery(scope: LeaveScope) {
    const or: any[] = [{ userId: { $in: scope.userIds.map((id) => new Types.ObjectId(id)) } }];
    if (scope.approverId) {
      const me = new Types.ObjectId(scope.approverId);
      or.push({ reportToUserId: me }, { reportToUserIds: me });
    }
    const q: any = { $or: or };
    if (scope.excludeUserId) q.userId = { $ne: new Types.ObjectId(scope.excludeUserId) };
    return q;
  }

  /** Leave requests a viewer may see (scope null = every leave, for admins). */
  findAllScoped(scope: LeaveScope | null, filters: any = {}) {
    const { __scope, ...rest } = filters || {};
    return this.findAll(scope ? { ...rest, __scope: scope } : rest);
  }

  findAllByUser(userId: string, filters: any = {}) {
    return this.findAll({
      ...filters,
      userId,
    });
  }

findAllByApprover(
  approverId: string,
  filters: any = {},
) {
  return this.findAll({
    ...filters,
    reportToUserId: approverId,
  });
}

  async countMonthlyByUser(userId: string, date = new Date(), excludeId?: string) {
    const start = new Date(date);
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setMonth(end.getMonth() + 1);
    end.setDate(0);
    end.setHours(23, 59, 59, 999);

    const query: any = {
      userId: new Types.ObjectId(userId),
      leaveDate: { $gte: start, $lte: end },
      status: { $in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
    };

    if (excludeId) {
      query._id = { $ne: new Types.ObjectId(excludeId) };
    }

    return this.model.countDocuments(query);
  }

  async findMonthlyByUser(userId: string, start: Date, end: Date, excludeId?: string) {
    const query: any = {
      userId: new Types.ObjectId(userId),
      status: { $in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
      $or: [
        { leaveFrom: { $lte: end }, leaveTo: { $gte: start } },
        { leaveDate: { $gte: start, $lte: end } },
      ],
    };

    if (excludeId) {
      query._id = { $ne: new Types.ObjectId(excludeId) };
    }

    return this.model.find(query).select('leaveFrom leaveTo leaveDate status').lean();
  }

  async findByUserInRange(userId: string, start: Date, end: Date, options: { excludeId?: string; leaveType?: LeaveType; statuses?: LeaveStatus[] } = {}) {
    const query: any = {
      userId: new Types.ObjectId(userId),
      $or: [
        { leaveFrom: { $lte: end }, leaveTo: { $gte: start } },
        { leaveDate: { $gte: start, $lte: end } },
      ],
    };

    if (options.excludeId) {
      query._id = { $ne: new Types.ObjectId(options.excludeId) };
    }

    if (options.leaveType) {
      query.leaveType = options.leaveType;
    }

    if (options.statuses?.length) {
      query.status = { $in: options.statuses };
    }

    return this.model.find(query).select('leaveFrom leaveTo leaveDate status leaveType subject revocations').lean();
  }

  async findEarliestLeaveDate(userId: string) {
    return this.model
      .findOne({
        userId: new Types.ObjectId(userId),
        status: { $in: [LeaveStatus.PENDING, LeaveStatus.APPROVED] },
      })
      .sort({ leaveFrom: 1, leaveDate: 1, createdAt: 1 })
      .select('leaveFrom leaveDate')
      .lean();
  }
  /** Sets the fields of one revoke request of a leave. */
  updateRevocation(leaveId: string, revocationId: string, fields: Record<string, any>) {
    const set: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) set[`revocations.$.${k}`] = v;
    return this.model
      .findOneAndUpdate(
        { _id: leaveId, 'revocations._id': new Types.ObjectId(revocationId) },
        { $set: set },
        { new: true },
      )
      .populate('userId', 'name email employeeId role')
      .populate('approvedBy', 'name email employeeId role')
      .populate('revocations.reviewedBy', 'name email employeeId');
  }

  /** Leaves with revoke requests in a status (scope null = every leave). */
  findWithRevocations(scope: LeaveScope | null, status = 'pending') {
    const query: any = { 'revocations.0': { $exists: true } };
    if (status && status !== 'all') query.revocations = { $elemMatch: { status } };
    if (scope) query.$and = [this.scopeQuery(scope)];
    return this.model
      .find(query)
      .populate('userId', 'name email employeeId')
      .populate('revocations.reviewedBy', 'name email employeeId')
      .sort({ updatedAt: -1 })
      .limit(500)
      .lean();
  }
}
