import { BadRequestException } from '@nestjs/common';
import { KraLogic } from './kra.logic';

const ROLE = '64b000000000000000000001';
const USER = '64b000000000000000000002';

function makeLogic(kra: any) {
  const data: any = {
    findByRoleId: async () => kra,
    upsertByRoleId: async (_r: string, d: any) => d,
    update: async (_id: string, d: any) => d,
  };
  const userModel: any = { findById: () => ({ populate: async () => ({ _id: USER }) }) };
  const logic = new KraLogic(data, {} as any, {} as any, userModel, {} as any);
  return logic;
}

const metrics = (m: Partial<Record<string, number>>) => ({
  answeredCalls: 0,
  talkTime: 0,
  dialCalls: 0,
  bookings: 0,
  demoConducts: 0,
  ...m,
});

describe('KRA attendance levels', () => {
  const kra = {
    levels: [
      { name: 'Full Day', status: 'present', match: 'all', criteria: [{ metric: 'answeredCalls', min: 20 }, { metric: 'talkTime', min: 5400 }] },
      { name: 'Late', status: 'late', match: 'any', criteria: [{ metric: 'answeredCalls', min: 15 }, { metric: 'bookings', min: 2 }] },
      { name: 'Half Day', status: 'half_day', match: 'all', criteria: [{ metric: 'answeredCalls', min: 10 }, { metric: 'talkTime', min: 2700 }] },
    ],
    fallbackStatus: 'absent',
  };

  const run = async (k: any, m: any) => {
    const logic = makeLogic(k);
    jest.spyOn(logic as any, 'getMetrics').mockResolvedValue(metrics(m));
    return logic.compareByRoleAndUser(ROLE, USER, new Date('2026-12-05T08:00:00Z'));
  };

  it('first level met (top to bottom) gives the status', async () => {
    expect((await run(kra, { answeredCalls: 25, talkTime: 6000 })).status).toBe('present');
    // AC 16 fails Full Day, meets Late (any)
    const late: any = await run(kra, { answeredCalls: 16, talkTime: 6000 });
    expect(late.status).toBe('late');
    expect(late.appliedCriteria).toBe('Late');
    expect((await run(kra, { answeredCalls: 12, talkTime: 3000 })).status).toBe('half_day');
    const none: any = await run(kra, { answeredCalls: 5, talkTime: 100 });
    expect(none.status).toBe('absent');
    expect(none.reason).toContain('No level met');
    expect(none.levels).toHaveLength(3);
    expect(none.levels[0].criteria[0]).toMatchObject({ metric: 'answeredCalls', min: 20, actual: 5, met: false });
  });

  it('uses the configured fallback status', async () => {
    expect((await run({ ...kra, fallbackStatus: 'other' }, {})).status).toBe('other');
  });

  it('old full-day / half-day KRAs still work', async () => {
    const legacy = { fullDayAnsweredCalls: 20, fullDayTalkTime: 5400, halfDayAnsweredCalls: 10, halfDayTalkTime: 0 };
    expect((await run(legacy, { answeredCalls: 20, talkTime: 5400 })).status).toBe('present');
    expect((await run(legacy, { answeredCalls: 12, talkTime: 10 })).status).toBe('half_day');
    expect((await run(legacy, { answeredCalls: 3 })).status).toBe('absent');
  });

  it('validates levels sent by the admin', async () => {
    const logic = makeLogic(null);
    await expect(logic.createOrUpdate({ roleId: ROLE, levels: [] })).rejects.toThrow(BadRequestException);
    await expect(
      logic.createOrUpdate({ roleId: ROLE, levels: [{ status: 'present', criteria: [{ metric: 'x', min: 1 }] }] }),
    ).rejects.toThrow('choose a metric');
    await expect(
      logic.createOrUpdate({
        roleId: ROLE,
        levels: [{ status: 'present', criteria: [{ metric: 'talkTime', min: 1 }, { metric: 'talkTime', min: 2 }] }],
      }),
    ).rejects.toThrow('added twice');
    const saved: any = await logic.createOrUpdate({
      roleId: ROLE,
      levels: [{ status: 'half_day', criteria: [{ metric: 'answeredCalls', min: '10' }] }],
      fallbackStatus: 'nonsense',
    });
    expect(saved).toEqual({
      levels: [{ name: 'Half Day', status: 'half_day', match: 'all', criteria: [{ metric: 'answeredCalls', min: 10 }] }],
      fallbackStatus: 'absent',
    });
  });
});
