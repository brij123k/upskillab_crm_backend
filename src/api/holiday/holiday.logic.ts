import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { Types } from 'mongoose';

import { HolidayData } from './holiday.data';
import { CreateHolidayDto } from 'src/dto/holiday/create-holiday.dto';
import { UpdateHolidayDto } from 'src/dto/holiday/update-holiday.dto';
import { HolidayType } from 'src/schema/holiday.schema';

@Injectable()
export class HolidayLogic {
  constructor(
    private readonly data: HolidayData,
    private readonly moduleRef: ModuleRef,
  ) {}

  private readonly logger = new Logger(HolidayLogic.name);

  /**
   * A holiday added / changed / removed for a day that already passed:
   * that day is decided again for every working employee (in the background).
   * Future days need nothing: the calendar shows the holiday from the list.
   */
  private redecideDays(dates: (Date | null | undefined)[], notPublic = false) {
    const yesterday = this.startOfDay(new Date());
    yesterday.setDate(yesterday.getDate() - 1);
    const changed = [...new Set(dates.filter(Boolean).map((d) => this.startOfDay(d as Date).getTime()))]
      .map((t) => new Date(t))
      .filter((d) => d <= yesterday);
    if (!changed.length) return;
    void (async () => {
      try {
        // A not-a-public holiday changes the count of the later ones of that
        // year too (the 6th not logged in is absent): decide those again.
        const keys = new Set(changed.map((d) => d.getTime()));
        if (notPublic) {
          const first = new Date(Math.min(...changed.map((d) => d.getTime())));
          const lastYear = Math.max(...changed.map((d) => d.getFullYear()));
          const later = await this.data.findNotPublicBetween(first, new Date(lastYear + 1, 0, 1));
          for (const h of later as any[]) {
            const d = this.startOfDay(h.date);
            if (d <= yesterday) keys.add(d.getTime());
          }
        }
        const days = [...keys].sort((a, b) => a - b).map((t) => new Date(t));
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { AttendanceLogic } = require('../attendance/attendance.logic');
        const attendance = this.moduleRef.get(AttendanceLogic, { strict: false });
        const employees = await attendance.workingEmployees();
        for (const e of employees) {
          for (const d of days) {
            if (e.joinedOn && e.joinedOn > d) continue;
            await attendance.redecideRange(e.userId, d, d, { notify: false });
          }
        }
        this.logger.log(`Holiday change: attendance of ${days.length} day(s) decided again for ${employees.length} employees`);
      } catch (e: any) {
        this.logger.warn(`Holiday change: attendance update failed: ${e?.message}`);
      }
    })();
  }

  private startOfDay(input: Date) {
    const date = new Date(input);
    date.setHours(0, 0, 0, 0);
    return date;
  }

  async create(dto: CreateHolidayDto) {
    if (!dto?.date) {
      throw new BadRequestException('Holiday date is required');
    }

    const date = new Date(dto.date);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Invalid holiday date');
    }

    const normalizedDate = this.startOfDay(date);

    const existing = await this.data.findByDate(normalizedDate);

    if (existing) {
      throw new ConflictException(
        'A holiday already exists for this date',
      );
    }

    const created = await this.data.create({
      name: dto.name.trim(),
      date: normalizedDate,
      description: dto.description?.trim(),
      type: dto.type || HolidayType.NATIONAL,
      isActive: dto.isActive ?? true,
    });
    this.redecideDays([normalizedDate], created.type === HolidayType.NOT_PUBLIC);
    return created;
  }

  findAll(query: any = {}) {
    return this.data.findAll(query);
  }

  async findOne(id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid holiday id');
    }

    const holiday = await this.data.findById(id);

    if (!holiday) {
      throw new NotFoundException('Holiday not found');
    }

    return holiday;
  }

  async update(id: string, dto: UpdateHolidayDto) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid holiday id');
    }

    const existing = await this.data.findById(id);

    if (!existing) {
      throw new NotFoundException('Holiday not found');
    }

    const payload: any = {};

    if (dto.name !== undefined) {
      payload.name = dto.name.trim();
    }

    if (dto.description !== undefined) {
      payload.description = dto.description?.trim();
    }

    if (dto.isActive !== undefined) {
      payload.isActive = dto.isActive;
    }

    if (dto.type !== undefined) {
      payload.type = dto.type;
    }

    if (dto.date !== undefined) {
      const date = new Date(dto.date);

      if (Number.isNaN(date.getTime())) {
        throw new BadRequestException('Invalid holiday date');
      }

      const normalizedDate = this.startOfDay(date);

      const duplicate = await this.data.findByDate(normalizedDate);

      if (
        duplicate &&
        duplicate._id.toString() !== id
      ) {
        throw new ConflictException(
          'A holiday already exists for this date',
        );
      }

      payload.date = normalizedDate;
    }

    const updated = await this.data.update(id, payload);
    const typeChanged = payload.type !== undefined && payload.type !== (existing.type || HolidayType.NATIONAL);
    const activeChanged = payload.isActive !== undefined && payload.isActive !== existing.isActive;
    const notPublic = existing.type === HolidayType.NOT_PUBLIC || payload.type === HolidayType.NOT_PUBLIC;
    this.redecideDays([existing.date, payload.date], notPublic && (typeChanged || activeChanged || !!payload.date));
    return updated;
  }

  async delete(id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid holiday id');
    }

    const existing = await this.data.findById(id);

    if (!existing) {
      throw new NotFoundException('Holiday not found');
    }

    const deleted = await this.data.delete(id);
    this.redecideDays([existing.date], existing.type === HolidayType.NOT_PUBLIC);
    return deleted;
  }

  async isHoliday(date: Date) {
    const normalizedDate = this.startOfDay(date);

    return this.data.findByDate(normalizedDate);
  }

  /** Active not-a-public holidays with from <= date < to, oldest first. */
  notPublicBetween(from: Date, to: Date) {
    return this.data.findNotPublicBetween(from, to);
  }
}