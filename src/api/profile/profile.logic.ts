import { BadRequestException } from '@nestjs/common';
import { Injectable, NotFoundException } from '@nestjs/common';
import { ProfileData } from './profile.data';
import { Types } from 'mongoose';
import { UserData } from '../user/user.data';

@Injectable()
export class ProfileLogic {
  constructor(private readonly profileData: ProfileData) { }

  private normalizePoolIds(data: any): Types.ObjectId[] | undefined {
    if (!data) return undefined;

    if (Array.isArray(data.poolIds) && data.poolIds.length) {
      return data.poolIds.map((id: string) => new Types.ObjectId(id));
    }

    if (data.poolId) {
      return [new Types.ObjectId(data.poolId)];
    }

    return undefined;
  }

 private normalizeProfilePayload(data: any) {
  const payload: any = { ...data };

  if (data.userId)
    payload.userId = new Types.ObjectId(data.userId);

  if (data.departmentId)
    payload.departmentId = new Types.ObjectId(data.departmentId);

  if (data.reportingSeniorId)
    payload.reportingSeniorId = new Types.ObjectId(data.reportingSeniorId);

  if (data.profileImage !== undefined)
    payload.profileImage = data.profileImage;

  if (data.address !== undefined)
    payload.address = data.address;

  if (data.bankDetails !== undefined)
    payload.bankDetails = data.bankDetails;

  if (data.educationalDetails !== undefined)
    payload.educationalDetails = data.educationalDetails;

  if (data.documents !== undefined)
    payload.documents = data.documents;

  const poolIds = this.normalizePoolIds(data);
  if (poolIds)
    payload.poolIds = poolIds;

  delete payload.poolId;

  return payload;
}

  createProfile(data: any) {
    return this.profileData.create(this.normalizeProfilePayload(data));
  }

  getAll() {
    return this.profileData.findAll();
  }

  async getProfilesByUserIds(userIds: any) {
    return this.profileData
      .findByUserIds(userIds);
  }

  async getBydepartmentId(departmentId: string, status?: string | string[]) {
    const profile = await this.profileData.getBydepId(departmentId, status);
    if (!profile) return [];
    return profile.filter((item: any) => item.userId);
  }
  async getById(id: string) {
    const profile = await this.profileData.findById(id);
    if (!profile) throw new NotFoundException('Profile not found');
    return profile;
  }

  async getByUserId(userId: string) {

  }

  async updateById(id: string, dto: any) {
    if (dto?.reportingSeniorId) {
      const current: any = await this.profileData.findById(id);
      if (current?.userId) await this.assertNoReportingLoop(String(current.userId), dto.reportingSeniorId);
    }
    return this.profileData.updateById(id, this.normalizeProfilePayload(dto));
  }

  async updateByUserId(userId: string, dto: any) {
    if (dto?.reportingSeniorId) await this.assertNoReportingLoop(userId, dto.reportingSeniorId);
    return this.profileData.updateByUserId(userId, this.normalizeProfilePayload(dto));
  }

  /**
   * A user cannot report to themselves or to anyone who (directly or further up)
   * reports to them: that makes a loop (A -> B -> A), which hung the team lookups.
   */
  async assertNoReportingLoop(userId: string, seniorId: any) {
    const me = String(userId || '');
    let current = seniorId ? String(seniorId) : '';
    if (!me || !current) return;
    const visited = new Set<string>();
    for (let depth = 0; current && depth < 50; depth++) {
      if (current === me) {
        throw new BadRequestException(
          depth === 0
            ? 'A user cannot report to themselves'
            : 'This reporting senior reports (directly or further up) to this user. Pick someone above them in the chain.',
        );
      }
      if (visited.has(current)) return; // an older loop higher up – not created by this change
      visited.add(current);
      const profile: any = await this.profileData.findByUserId(current);
      current = profile?.reportingSeniorId ? String(profile.reportingSeniorId) : '';
    }
  }

  deleteById(id: string) {
    return this.profileData.deleteById(id);
  }

  deleteByUserId(userId: string) {
    return this.profileData.deleteByUserId(userId);
  }


}
