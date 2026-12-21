import { Injectable } from '@nestjs/common';
import { LeadHistoryData } from './lead-history.data';
import { LeadActionType } from 'src/schema/lead_management/lead-history.schema';
import { Lead } from 'src/schema/lead_management/lead.schema';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { LeadStage } from 'src/schema/lead_management/lead-stage.schema';
import { User } from 'src/schema/user.schema';

@Injectable()
export class LeadHistoryLogic {
  constructor(
    private readonly historyData: LeadHistoryData,
    @InjectModel(Lead.name)
    private readonly leadModel: Model<Lead>,
    @InjectModel(LeadStage.name)
    private readonly stageModel: Model<LeadStage>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
  ) {}

  async log(data: {
    leadId: string;
    actionType: LeadActionType;
    fromUser?: string;
    meet_log?:string;
    toUser?: string;
    actionBy: string;
    changes?: Record<string, any>;
    reason?:string;
  }) {
    const lead = await this.leadModel.findOne({leadId:Number(data.leadId)}).select('_id').lean()
    if(!lead){
      return false
    }
    return this.historyData.create(data);
  }

  /**
   * Timeline of one lead. `changes` is a free-form object, so ids stored in it
   * (call / interaction stage, edited lead's stage and owner) are turned into
   * names here for the UI: changes.stageName, changes.from/to.stageName,
   * changes.from/to.assignedToName.
   */
  async getHistoryByLead(leadId: string) {
    const rows: any[] = await this.historyData.findByLeadId(leadId).populate('meet_log').lean();
    const stageIds = new Set<string>();
    const userIds = new Set<string>();
    const idOf = (v: any) => {
      const id = v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '';
      return Types.ObjectId.isValid(id) ? id : '';
    };
    for (const r of rows) {
      const c = r.changes || {};
      [c.stageId, c.from?.stageId, c.to?.stageId].map(idOf).filter(Boolean).forEach((id) => stageIds.add(id));
      [c.from?.assignedTo, c.to?.assignedTo, c.assignedTo?.from, c.assignedTo?.to, c.userId]
        .map(idOf)
        .filter(Boolean)
        .forEach((id) => userIds.add(id));
    }
    const [stages, users] = await Promise.all([
      stageIds.size ? this.stageModel.find({ _id: { $in: [...stageIds].map((id) => new Types.ObjectId(id)) } }).select('name').lean() : [],
      userIds.size ? this.userModel.find({ _id: { $in: [...userIds].map((id) => new Types.ObjectId(id)) } }).select('name').lean() : [],
    ]);
    const stageName = new Map((stages as any[]).map((s) => [String(s._id), s.name]));
    const userName = new Map((users as any[]).map((u) => [String(u._id), u.name]));
    const named = (obj: any) => {
      if (!obj || typeof obj !== 'object') return obj;
      const out = { ...obj };
      const sid = idOf(obj.stageId);
      if (sid && stageName.has(sid)) out.stageName = stageName.get(sid);
      const uid = idOf(obj.assignedTo);
      if (uid && userName.has(uid)) out.assignedToName = userName.get(uid);
      return out;
    };
    return rows.map((r) => {
      if (!r.changes || typeof r.changes !== 'object') return r;
      const c = named(r.changes);
      if (c.from && typeof c.from === 'object') c.from = named(c.from);
      if (c.to && typeof c.to === 'object') c.to = named(c.to);
      const uid = idOf(c.userId);
      if (uid && userName.has(uid)) c.userName = userName.get(uid);
      if (c.assignedTo && typeof c.assignedTo === 'object' && ('from' in c.assignedTo || 'to' in c.assignedTo)) {
        c.assignedTo = {
          ...c.assignedTo,
          fromName: userName.get(idOf(c.assignedTo.from)) || '',
          toName: userName.get(idOf(c.assignedTo.to)) || '',
        };
      }
      return { ...r, changes: c };
    });
  }
}
