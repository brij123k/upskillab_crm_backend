/**
 * Re-run attendance for chosen days only (every working employee), with the
 * current rules. Days changed by hand are kept, no absent mails, and the
 * sandwich rule only changes days inside the window.
 *
 *   npx nest build
 *   node -r tsconfig-paths/register dist/scripts/rerun-attendance-days.js 2026-12-01 2026-12-02
 *
 * The records of those days are saved to _backups/ first.
 */
process.env.DISABLE_CRONS = 'true';

import * as fs from 'fs';
import * as path from 'path';
import { NestFactory } from '@nestjs/core';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { AppModule } from '../app.module';
import { AttendanceLogic } from '../api/attendance/attendance.logic';

const parseDay = (v: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) throw new Error('Usage: rerun-attendance-days.js YYYY-MM-DD [YYYY-MM-DD]');
  const [y, m, d] = v.split('-').map(Number);
  return new Date(y, m - 1, d); // server-local midnight, like attendance dates
};

async function main() {
  const from = parseDay(process.argv[2]);
  const to = parseDay(process.argv[3] || process.argv[2]);
  const yesterday = new Date();
  yesterday.setHours(0, 0, 0, 0);
  yesterday.setDate(yesterday.getDate() - 1);
  if (to < from) throw new Error('End day is before start day');
  if (to > yesterday) throw new Error('Only past days (yesterday at most) can be re-run');
  const end = new Date(to);
  end.setHours(23, 59, 59, 999);

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const db = app.get<Connection>(getConnectionToken()).db!;
    const col = db.collection('attendances');
    const before = await col.find({ date: { $gte: from, $lte: end } }).toArray();
    const dir = path.resolve(process.cwd(), '_backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `attendance-days-${process.argv[2]}_${process.argv[3] || process.argv[2]}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ from, to, attendance: before }, null, 1));
    console.log(`BACKUP ${file} (${before.length} records)`);

    const logic: any = app.get(AttendanceLogic, { strict: false });
    const employees: { userId: string; joinedOn: Date | null }[] = await logic.workingEmployees();
    let done = 0;
    let failed = 0;
    for (const e of employees) {
      try {
        const start = e.joinedOn && e.joinedOn > from ? e.joinedOn : from;
        if (start > to) continue;
        for (let d = new Date(start); d <= to; d.setDate(d.getDate() + 1)) {
          await logic.decideDay(e.userId, new Date(d), { notify: false });
        }
        await logic.applySandwich(e.userId, start, to, { notify: false, onlyWithin: true });
        done += 1;
      } catch (err: any) {
        failed += 1;
        console.log(`FAILED ${e.userId}: ${err?.message}`);
      }
    }
    console.log(`DONE employees=${done} failed=${failed}`);

    const after = await col.find({ date: { $gte: from, $lte: end } }).toArray();
    const count = (rows: any[]) => rows.reduce((m: any, r: any) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
    console.log(`BEFORE ${JSON.stringify(count(before))}`);
    console.log(`AFTER  ${JSON.stringify(count(after))}`);
    const outside = await col.countDocuments({
      updatedAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
      date: { $lt: from },
      'kraResult.source': 'sandwich',
    });
    console.log(`SANDWICH_OUTSIDE_WINDOW ${outside}`);
  } finally {
    await app.close();
  }
}

main().then(() => process.exit(0)).catch((e) => {
  console.error('FAILED', e?.message || e);
  process.exit(1);
});
