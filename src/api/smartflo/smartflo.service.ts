import {
  Injectable,
  HttpException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import axios from 'axios';
import { Model, Types } from 'mongoose';
import { CallLog } from 'src/schema/call-log.schema';
import { Lead } from 'src/schema/lead_management/lead.schema';
import { SocketGateway } from '../socket/socket.gateway';
import { LeadHistoryLogic } from '../lead_management/lead-history/lead-history.logic';
import { UserActivityLogic } from '../user-activity/user-activity.logic';
import { CallLogReview } from 'src/schema/all-log-review.schema';
import { LeadActionType } from 'src/schema/lead_management/lead-history.schema';
import { User } from 'src/schema/user.schema';
import { EnrolledLead } from 'src/schema/enrolled_leads/enrolled-lead.schema';
import { LeadStage } from 'src/schema/lead_management/lead-stage.schema';
import { LeadStageHistory } from 'src/schema/lead_management/LeadStageHistory.schema';
import { IvrSetting } from 'src/schema/ivr-setting.schema';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Gap between Smartflo calls in bulk updates (limit is ~3 req/s for the account). */
const SMARTFLO_PACE_MS = 700;

/** Last 10 digits of a phone number (Indian mobile without country code). */
const lastTenDigits = (num?: string | number | null) =>
  String(num ?? '').replace(/\D/g, '').slice(-10);

@Injectable()
export class SmartfloService {
  constructor(
      @InjectModel(CallLog.name)
    private readonly callLogModel: Model<CallLog>,
    @InjectModel(Lead.name)
    private readonly leadModel: Model<Lead>,

    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly socketGateway: SocketGateway,

    private readonly leadHistoryLogic: LeadHistoryLogic,
    private readonly userActivityLogic: UserActivityLogic,

        @InjectModel(CallLogReview.name)
        private readonly model: Model<CallLogReview>,

    @InjectModel(EnrolledLead.name)
    private readonly enrolledLeadModel: Model<EnrolledLead>,

    @InjectModel(LeadStage.name)
    private readonly leadStageModel: Model<LeadStage>,

    @InjectModel(LeadStageHistory.name)
    private readonly leadStageHistoryModel: Model<LeadStageHistory>,

    @InjectModel(IvrSetting.name)
    private readonly ivrSettingModel: Model<IvrSetting>,
    ) { }
   

  private baseUrl = process.env.SMARTFLO_BASE_URL;
  private baseUrl2 = process.env.SMARTFLO_BASE_URL2;
  private apiKey = process.env.SMARTFLO_API_KEY;

  /**
   * Smartflo failures, with the real cause logged. "Smartflo Error: undefined"
   * used to hide network errors (timeout / DNS / refused) because only the
   * response body was printed, and there is no body when Smartflo never answers.
   */
  private smartfloError(error: any, endpoint: string) {
    const status = error?.response?.status;
    const body = error?.response?.data;
    console.error('Smartflo Error:', {
      endpoint,
      status: status ?? null,
      code: error?.code ?? null, // e.g. ECONNABORTED (timeout), ENOTFOUND, ECONNREFUSED
      message: error?.message,
      response: body ?? null,
    });
    if (status) {
      // 422s carry the real reason in "errors", e.g. ["Each value in caller_id must be of type number."]
      const fieldErrors = Array.isArray(body?.errors) ? body.errors.filter(Boolean).join('; ') : '';
      const base = typeof body === 'string' ? body : body?.message || body?.error || body?.msg;
      const detail = [base, fieldErrors].filter(Boolean).join(' – ');
      return new HttpException(
        { message: `Smartflo rejected the request${detail ? `: ${detail}` : ` (HTTP ${status})`}`, smartflo: body ?? null },
        status,
      );
    }
    const reason =
      error?.code === 'ECONNABORTED' ? 'Smartflo did not answer in time' : `Could not reach Smartflo (${error?.code || error?.message || 'network error'})`;
    return new HttpException({ message: `${reason}. Please try again.` }, 502);
  }

  // ✅ COMMON REQUEST FUNCTION
  private async makeRequest(
    method: 'GET' | 'POST' | 'PATCH',
    endpoint: string,
    data?: any,
    params?: any,
  ) {
    try {
      const response = await axios({
        method,
        url: `${this.baseUrl}${endpoint}`,
        headers: {
          Authorization:`Bearer ${this.apiKey}`,
          'Accept':'application/json',
          'Content-Type': 'application/json',
        },
        data,
        params,
        timeout: 20_000,
      });

      return response.data;
    } catch (error) {
      throw this.smartfloError(error, endpoint);
    }
  }

   private async makeRequest2(
    method: 'GET' | 'POST',
    endpoint: string,
    data?: any,
    params?: any,
  ) {
    try {
      const response = await axios({
        method,
        url: `${this.baseUrl2}${endpoint}`,
        headers: {
          Authorization:`Bearer ${this.apiKey}`,
          'Accept':'application/json',
          'Content-Type': 'application/json',
        },
        data,
        params,
        timeout: 20_000,
      });

      return response.data;
    } catch (error) {
      throw this.smartfloError(error, endpoint);
    }
  }

  async createIVRUser(payload: {
    name: string;
    phone: string;
    email?: string;
    login_id?:string;
    password?:string;
    caller_ids?:string[];
  }) {
    return this.makeRequest('POST', '/user', {
      create_agent: true,
      create_web_login: true,
      status: true,
      name: payload.name,
      number: payload.phone,
      email: payload.email,
      login_id: payload.login_id,
      user_role: 94922,
      password: payload.password,
      caller_id: payload.caller_ids
    });
  }


async getCallerIds() {
  const response = await this.makeRequest('GET', '/my_number');

  const numbers = response || [];

  return numbers
    .map((num: any) => ({
      label: num.alias,
      value: num.did,
      callerId: num.id,
      id: num.id,
    }));
}

/**
 * Number used as caller_id for click to call: the employee's own assigned DID,
 * then the number applied to everyone, then env CALLERID. Smartflo uses the
 * account's pilot number when caller_id is left out.
 */
private async resolveCallerNumber(userId?: string): Promise<string | undefined> {
  let own: string | undefined;
  if (userId && Types.ObjectId.isValid(String(userId))) {
    const u: any = await this.userModel
      .findById(userId)
      .select('ivrCallerNumber IVREnabled')
      .lean();
    if (u?.IVREnabled && u?.ivrCallerNumber) own = u.ivrCallerNumber;
  }
  if (!own) {
    const setting: any = await this.ivrSettingModel.findOne({ key: 'default' }).lean();
    own = setting?.did;
  }
  const n = lastTenDigits(own || process.env.CALLERID);
  return n.length === 10 ? n : undefined;
}

/**
 * PATCH /v1/user/{id}, retrying on 429 "Too Many Requests" (account-level rate
 * limit, no Retry-After header is documented) with a growing wait.
 */
private async patchUserWithRetry(smartfloUserId: string, body: any) {
  const waits = [1500, 3000, 6000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await this.makeRequest('PATCH', `/user/${smartfloUserId}`, body);
    } catch (e: any) {
      const status = typeof e?.getStatus === 'function' ? e.getStatus() : undefined;
      if (status !== 429 || attempt >= waits.length) throw e;
      await sleep(waits[attempt]);
    }
  }
}

/** All Smartflo users (GET /v1/users is paged with last_seen_id / has_more). */
private async fetchAllSmartfloUsers(): Promise<any[]> {
  const all: any[] = [];
  let lastSeenId: any = undefined;
  for (let page = 0; page < 50; page++) {
    const res: any = await this.makeRequest('GET', '/users', undefined, {
      limit: 100,
      ...(lastSeenId ? { last_seen_id: lastSeenId } : {}),
    });
    const rows = Array.isArray(res) ? res : res?.data || [];
    all.push(...rows);
    if (Array.isArray(res) || !res?.has_more || !res?.last_seen_id || rows.length === 0) break;
    lastSeenId = res.last_seen_id;
  }
  return all;
}

/**
 * Who gets a bulk-applied number: IVR-registered, status "active" and not
 * blocked. Inactive / probation / resigned / blocked users are skipped.
 */
private readonly eligibleIvrFilter = {
  IVREnabled: true,
  status: 'active',
  isBlocked: { $ne: true },
};

/** Counts of everyone the bulk apply leaves out, by reason. */
private async skippedIvrCounts() {
  const [notIvr, ivrNotActive, ivrBlocked] = await Promise.all([
    this.userModel.countDocuments({ IVREnabled: { $ne: true } }),
    this.userModel.countDocuments({ IVREnabled: true, status: { $ne: 'active' } }),
    this.userModel.countDocuments({ IVREnabled: true, status: 'active', isBlocked: true }),
  ]);
  return { notIvr, ivrNotActive, ivrBlocked, total: notIvr + ivrNotActive + ivrBlocked };
}

/** Current IVR number applied to everyone, if any. */
async getIvrSetting() {
  const setting: any = await this.ivrSettingModel.findOne({ key: 'default' }).lean();
  const [total, ivr, skipped] = await Promise.all([
    this.userModel.countDocuments({}),
    this.userModel.countDocuments(this.eligibleIvrFilter),
    this.skippedIvrCounts(),
  ]);
  return {
    callerId: setting?.callerId ?? null,
    did: setting?.did ?? null,
    alias: setting?.alias ?? null,
    appliedAt: setting?.appliedAt ?? null,
    lastResult: setting?.lastResult ?? null,
    envFallback: process.env.CALLERID || null,
    totalUsers: total,
    ivrUsers: ivr, // eligible: IVR + active + not blocked
    skipped,
  };
}

/**
 * Apply one Smartflo number to every IVR-registered employee at once:
 * PATCH /v1/user/{id} { caller_id: [<my_number id>] } on Smartflo, then save
 * the DID on the CRM user so click to call sends it as caller_id. Only active,
 * unblocked IVR-registered employees are updated; everyone else is skipped.
 */
async applyNumberToAll(callerId: string, appliedBy?: string) {
  if (!callerId) throw new BadRequestException('Choose a number to apply');

  const numbers = await this.getCallerIds();
  const chosen = numbers.find((n: any) => String(n.id) === String(callerId));
  if (!chosen) {
    throw new BadRequestException('That number is not on your Smartflo account any more');
  }

  const [smartfloUsers, crmUsers] = await Promise.all([
    this.fetchAllSmartfloUsers(),
    this.userModel
      .find(this.eligibleIvrFilter)
      .select('_id name number email smartfloUserId')
      .lean(),
  ]);
  const skipped = await this.skippedIvrCounts();

  const byId = new Map<string, any>();
  const byPhone = new Map<string, any>();
  const byLogin = new Map<string, any>();
  for (const su of smartfloUsers) {
    byId.set(String(su.id), su);
    const phone = lastTenDigits(su?.agent?.follow_me_number);
    if (phone.length === 10) byPhone.set(phone, su);
    if (su?.login_id) byLogin.set(String(su.login_id).toLowerCase(), su);
  }

  const updated: any[] = [];
  const failed: any[] = [];
  const notOnSmartflo: any[] = [];

  let first = true;
  for (const u of crmUsers as any[]) {
    // Smartflo allows ~3 requests/second for the whole account (all APIs), so pace the updates.
    if (!first) await sleep(SMARTFLO_PACE_MS);
    first = false;
    const phone = lastTenDigits(u.number);
    const loginGuess = String(u.email || '').split('@')[0].toLowerCase();
    const su =
      (u.smartfloUserId && byId.get(String(u.smartfloUserId))) ||
      (phone.length === 10 && byPhone.get(phone)) ||
      (loginGuess && byLogin.get(loginGuess));

    const who = { userId: String(u._id), name: u.name, number: u.number };
    if (!su) {
      notOnSmartflo.push({ ...who, reason: 'No Smartflo user with this mobile number' });
      continue;
    }
    try {
      // Smartflo rejects strings here ("Each value in caller_id must be of type number"),
      // although the patch-a-user docs list it as array of string.
      await this.patchUserWithRetry(String(su.id), { caller_id: [Number(chosen.id)] });
      await this.userModel.updateOne(
        { _id: u._id },
        {
          $set: {
            smartfloUserId: String(su.id),
            CallerIds: [Number(chosen.id)],
            ivrCallerNumber: chosen.value,
          },
        },
      );
      updated.push({ ...who, smartfloUserId: String(su.id) });
    } catch (e: any) {
      failed.push({ ...who, reason: e?.getResponse?.()?.message || e?.message || 'Smartflo update failed' });
    }
  }

  const lastResult = {
    updated: updated.length,
    failed: failed.length,
    notOnSmartflo: notOnSmartflo.length,
    skippedNotIvr: skipped.notIvr,
    skippedNotActive: skipped.ivrNotActive,
    skippedBlocked: skipped.ivrBlocked,
  };

  // Becomes the click-to-call default only when at least one employee got it,
  // so a failed run does not switch everyone's outgoing number.
  if (updated.length > 0) {
    await this.ivrSettingModel.updateOne(
      { key: 'default' },
      {
        $set: {
          callerId: String(chosen.id),
          did: chosen.value,
          alias: chosen.label,
          appliedAt: new Date(),
          lastResult,
          ...(appliedBy && Types.ObjectId.isValid(appliedBy)
            ? { appliedBy: new Types.ObjectId(appliedBy) }
            : {}),
        },
      },
      { upsert: true },
    );
  }

  return {
    message:
      updated.length > 0
        ? `${chosen.value} applied to ${updated.length} IVR employee${updated.length === 1 ? '' : 's'}`
        : 'No IVR employee could be updated on Smartflo',
    number: { id: chosen.id, did: chosen.value, alias: chosen.label },
    ...lastResult,
    details: { updated, failed, notOnSmartflo },
  };
}

async clickToCall(dto:any,user:any) {
  const lead = await this.leadModel.findOne({leadId:dto.leadId})
  if(!lead){
    throw new NotFoundException("Lead Not Found")
  }
  const agent = lastTenDigits(user?.number);
  if (agent.length !== 10) {
    throw new BadRequestException(
      'Your mobile number is not set on your user profile, so the call cannot be connected',
    );
  }
  const destination = lastTenDigits(lead.phone);
  if (destination.length !== 10) {
    throw new BadRequestException('This lead has no valid 10-digit mobile number');
  }
  const callerId = await this.resolveCallerNumber(user?.userId);
  const response = await this.makeRequest2('POST', '/click_to_call', {
    async: 1,
    agent_number: Number(agent),
    destination_number: Number(destination),
    ...(callerId ? { caller_id: callerId } : {}),
  });
  console.log("Click To Call Response:",response)
  await this.callLogModel.create({
    refId: response.ref_id,
    leadId: lead.leadId,
    userId: user.userId,
    agentNumber: user.number,
    customerNumber: lead.phone,
    isFormSubmitted: false,
});
return response
}

/**
 * Click to call an enrolled lead (Upskillab student). Same Smartflo flow as
 * sales leads; the call log is linked with enrolledLeadId instead of leadId.
 */
async clickToCallEnrolled(
  enrolled: { _id: any; mobileNumber?: string; fullName?: string },
  user: any,
) {
  const destination = lastTenDigits(enrolled.mobileNumber);
  if (destination.length !== 10) {
    throw new BadRequestException('This student has no valid mobile number');
  }
  const agent = lastTenDigits(user?.number);
  if (agent.length !== 10) {
    throw new BadRequestException(
      'Your mobile number is not set on your user profile, so the call cannot be connected',
    );
  }
  const callerId = await this.resolveCallerNumber(user?.userId);
  const response = await this.makeRequest2('POST', '/click_to_call', {
    async: 1,
    agent_number: Number(agent),
    destination_number: Number(destination),
    ...(callerId ? { caller_id: callerId } : {}),
  });
  const call = await this.callLogModel.create({
    refId: response?.ref_id,
    enrolledLeadId: new Types.ObjectId(String(enrolled._id)),
    userId: user.userId,
    agentNumber: agent,
    customerNumber: destination,
    isFormSubmitted: false,
  });
  return { ...response, callId: call._id };
}

/** Socket payload for a finished call (sales lead or enrolled lead). */
private async callCompletedPayload(call: any) {
  const payload: any = {
    callId: call._id,
    leadId: call.leadId,
    duration: call.duration,
    call,
  };
  if (call.enrolledLeadId) {
    const enrolled: any = await this.enrolledLeadModel
      .findById(call.enrolledLeadId)
      .select('fullName mobileNumber stageId stageName')
      .lean();
    payload.type = 'enrolled';
    payload.enrolledLeadId = call.enrolledLeadId;
    payload.enrolledLead = enrolled;
  }
  return payload;
}

async hanldeWebhook(body:any){
  let {
      ref_id,   
      duration,
      start_stamp,
      recording_url,
      call_status,
    } = body;

    const call = await this.callLogModel.findOne({ refId: ref_id });
    if(call_status!=="answered"){
      duration=0
    }
    if (!call) return { success: true };
    call.duration = duration;
    call.startedAt = new Date(start_stamp);
    call.recording_url=recording_url
    await call.save();
    // 🔥 trigger frontend
  this.socketGateway.emitCallEvent(
    call.userId.toString(),
    'call-completed',
    await this.callCompletedPayload(call),
  );
    return true
}

async hanldeWebhookCallBack(body: any) {
  let {
    caller_id_number,
    customer_no_with_prefix,
  } = body;

  // 🔍 Step 1: Try with country code
  let lead = await this.leadModel.findOne({
    phone: customer_no_with_prefix,
  });

  // 🔍 Step 2: Fallback → without country code
  if (!lead) {
    lead = await this.leadModel.findOne({
      phone: caller_id_number,
    });
  }

  if (!lead) {
    return false;
  }
  if(lead.assignedTo){
  this.socketGateway.emitToUser(
    lead.assignedTo?.toString(),
    'callBack-received',
    {
      leadId: lead.leadId,
      leadName:lead.name,
      lead:lead
    },
  );
}
  return true;
}


async hanldeWebhookCallDone(body: any) {
  // 🔹 Extract agent number (handle both formats)
  const agentNumber =
    body['answered_agent[agent_number]'] ||
    body['answered_agent[number]'];

  const callerNumber = body?.caller_id_number;
  const fullNumber = body?.customer_no_with_prefix;
  const duration = body?.duration;
  const startStamp = body?.start_stamp;
  const recording_url=body?.recording_url;
console.log(agentNumber)
  // 🔹 Normalize numbers
  const normalize = (num: string) =>
    num?.replace(/\D/g, '').slice(-10);

  // 🔍 Find lead (single query - optimized)
  let lead = await this.leadModel.findOne({
    phone: { $in: [fullNumber, callerNumber] },
  });

  // 🎓 Not a sales lead → maybe an enrolled student (Upskillab)
  if (!lead) {
    const digits = lastTenDigits(fullNumber || callerNumber);
    const enrolled: any =
      digits.length === 10
        ? await this.enrolledLeadModel
            .findOne({
              mobileNumber: {
                $in: [digits, `91${digits}`, `+91${digits}`, fullNumber, callerNumber].filter(Boolean),
              },
            })
            .select('_id assignedTo')
            .lean()
        : null;
    if (enrolled?.assignedTo) {
      const call = await this.callLogModel.create({
        enrolledLeadId: enrolled._id,
        userId: enrolled.assignedTo.toString(),
        agentNumber: normalize(agentNumber),
        customerNumber: callerNumber,
        duration: duration,
        isFormSubmitted: false,
        recording_url,
        startedAt: new Date(startStamp),
      });
      this.socketGateway.emitCallEvent(
        call.userId.toString(),
        'call-completed',
        await this.callCompletedPayload(call),
      );
      return true;
    }
  }

  // ❌ Lead not found → unknown call
  if (!lead) {
    const user = await this.userModel.findOne({
      number: { $in: [agentNumber, normalize(agentNumber)] },
    });

    if (!user) return false;

    this.socketGateway.emitToUser(
      user._id.toString(),
      'Unknow-call',
      {
        message: 'You got an unknown call....',
        number: callerNumber,
        duration:duration,
        startStamp,
        recording_url,
      },
    );

    return true;
  }

  // ✅ Create call log
  const call = await this.callLogModel.create({
    leadId: lead.leadId,
    userId: lead.assignedTo?.toString(),
    agentNumber: normalize(agentNumber),
    customerNumber: callerNumber,
    duration: duration,
    isFormSubmitted: false,
    recording_url,
    startedAt: new Date(startStamp),
  });

  // 🔔 Notify user
  if (call.userId) {
    this.socketGateway.emitCallEvent(
      call.userId.toString(),
      'call-completed',
    {
      callId: call._id,
      leadId: call.leadId,
      duration: call.duration,
      call:call
    },
    );
  }

  console.log('Lead Found:', lead);

  return true;
}


async updateCallLog(body:any){
  const { callId, outcome, stageId,remark } = body;

  const call = await this.callLogModel.findById(callId);

    if (!call) throw new Error('Call not found');
    if (call.enrolledLeadId || !call.leadId) {
      // Enrolled-lead calls use POST /enrolled-leads/calls/:callId/feedback
      throw new BadRequestException(
        'This call is with an enrolled student; submit its details from the Enrolled Leads page',
      );
    }

    call.outcome = outcome;
    call.stageId = stageId;
    call.isFormSubmitted = true;

    await call.save();

    // 🔥 update lead stage – and record it like every other stage change
    // (LeadStageHistory feeds the activity reports; lead history shows it).
    await this.applyCallStageChange(call, stageId);

    await this.leadHistoryLogic.log({
        leadId: call.leadId.toString(),
        actionType: LeadActionType.CALL_LOG,
        actionBy: call.userId.toString(),
        changes: call,
        reason:remark
      });
    
      // 3️⃣ User Activity
      await this.userActivityLogic.log({
        userId: call.userId.toString(),
        action: 'CALL_LOGGED',
        referenceType: 'LEAD',
        referenceId: call.leadId.toString(),
        meta: {
          message:"Call Log created",
          call},
      });
    
      // 4️⃣ Create Review IF provided
      if (remark) {
        await this.createreview({
          leadId: call.leadId,
          callLogId: call._id,
          userId: call.userId,
          remark,
        });
      }
}
  createreview(data: any) {
    return this.model.create(data);
  }

  /**
   * Stage chosen in the after-call form. Only when it differs from the lead's
   * current stage: updates the lead (stageChangedAt / modifiedBy too), writes a
   * LeadStageHistory row and a "stage changed by call" lead-history entry.
   */
  private async applyCallStageChange(call: any, stageId: any) {
    if (!stageId || !Types.ObjectId.isValid(String(stageId))) return;
    const lead: any = await this.leadModel.findOne({ leadId: call.leadId }).select('_id leadId stageId').lean();
    if (!lead) return;
    if (lead.stageId && String(lead.stageId) === String(stageId)) return; // no change

    const [newStage, oldStage]: any[] = await Promise.all([
      this.leadStageModel.findById(stageId).select('name').lean(),
      lead.stageId ? this.leadStageModel.findById(lead.stageId).select('name').lean() : null,
    ]);
    const now = new Date();
    const userId = call.userId ? String(call.userId) : undefined;

    await this.leadModel.updateOne(
      { _id: lead._id },
      {
        $set: {
          stageId: new Types.ObjectId(String(stageId)),
          stageChangedAt: now,
          modifiedAt: now,
          ...(userId ? { modifiedBy: userId } : {}),
        },
      },
    );

    if (userId) {
      await this.leadStageHistoryModel.create({
        leadId: lead._id,
        stageId: new Types.ObjectId(String(stageId)),
        stageName: newStage?.name || 'Unknown',
        userId: new Types.ObjectId(userId),
        changedAt: now,
        source: 'call',
        callLogId: call._id,
      });
      await this.leadHistoryLogic.log({
        leadId: String(call.leadId),
        actionType: LeadActionType.STAGE_CHANGED_CallS,
        actionBy: userId,
        changes: { status: { from: oldStage?.name || '-', to: newStage?.name || '-' } },
      });
    }
  }

}