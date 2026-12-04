/**
 * Runnable self-check for the HR Monthly Employee Attendance view.
 *   npx tsx src/routes.hr.monthlyAttendance.selfcheck.ts
 *
 * Drives the REAL hr router (authenticate + checkPermission + controller +
 * buildMyAttendance) over real HTTP. Only the database is stubbed.
 *
 * Properties: GET /hr/attendance/monthly is gated like GET /hr/attendance
 * (hr.attendance.view); month bounds are validated; every date of the month
 * from the join date on is labelled (weekly off / holiday / no record /
 * recorded / future), nothing before joining is listed or counted; totals
 * equal summarizeMyAttendance and the My Attendance page; the endpoint never
 * writes.
 */
process.env.AUTH_TOKEN_SECRET ||= 'hr-monthly-selfcheck-secret-0123456789abcdef';
process.env.NODE_ENV ||= 'test';

import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';

let failed = 0;
const ok = (cond: boolean, label: string) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}`); failed++; }
};

// ── fixtures ──────────────────────────────────────────────────────────────
// October 2026: the 1st is a Thursday; Sundays 4/11/18/25; Oct 2 a company holiday;
// Oct 20 an OPTIONAL holiday (still a working day).
const users = new Map<number, string>([[1, 'SuperAdmin'], [2, 'HR'], [3, 'Staff'], [4, 'Coarse'], [5, 'Nobody']]);
const rolePermissions = new Map<string, string[]>([
  ['SuperAdmin', []],
  ['HR', ['hr.attendance.view']],
  ['Staff', ['hr.attendance', 'hr.leave.self']], // legacy write capability, no list view
  ['Coarse', ['hr.view']],                       // existing coarse→granular bridge
  ['Nobody', []],
]);
const employees = [
  { id: 10, user_id: 3, employee_code: 'EMP-10', department: 'Dev', designation: 'Engineer', name: 'Staff Sam', join_date: '2026-01-05', employment_status: 'active' },
  { id: 11, user_id: 2, employee_code: 'EMP-11', department: 'HR', designation: 'Manager', name: 'Hana HR', join_date: '2025-06-01', employment_status: 'active' },
  { id: 12, user_id: null, employee_code: 'EMP-12', department: 'Dev', designation: 'Intern', name: 'New Joiner', join_date: '2026-10-14', employment_status: 'active' },
];
const holidays = [
  { d: '2026-10-02', name: 'Gandhi Jayanti', optional: false },
  { d: '2026-10-20', name: 'Optional Festival', optional: true },
];
const row = (date: string, status: string, work_hours: number, check_in: string | null = null, check_out: string | null = null) =>
  ({ employee_id: 10, date_ymd: date, check_in, lunch_out: null, lunch_in: null, check_out, work_hours, status, late_checkin: status === 'late', late_after_lunch: false, leave_type: null });
// HR Notes live on the attendance row (attendance.notes), as Daily Attendance saves them.
const LONG_NOTE = 'Arrived late due to a client call that ran over.\nManager approved; follow up on the pending timesheet before Friday. Long note text. Long note text. Long note text. Long note text. Long note text. Long note text. Long note text. Long note text. Long note text. Long note text. Long note text. Long note text. ';
const attendance: (ReturnType<typeof row> & { notes?: string | null })[] = [
  { ...row('2026-09-30', 'present', 8, '09:00:00', '17:00:00'), notes: 'September note' }, // outside the month
  { ...row('2026-10-01', 'present', 8, '09:00:00', '17:00:00'), notes: 'Client visit in the afternoon.' },
  row('2026-10-02', 'present', 8, '09:00:00', '17:00:00'), // on a holiday → not counted
  { ...row('2026-10-03', 'late', 7.5, '10:30:00', '18:00:00'), notes: LONG_NOTE },
  { ...row('2026-10-04', 'present', 6, '09:00:00', '15:00:00'), notes: 'Worked Sunday for the release.' }, // on a Sunday → not counted
  { ...row('2026-10-05', 'absent', 0), notes: '   ' },     // RECORDED absent; blank note
  row('2026-10-06', 'half_day', 4, '09:00:00', null),
  row('2026-10-07', 'leave_full_day', 0),
  row('2026-10-08', 'leave_half_day', 3.75),
  // Employee 12 (joins 2026-10-14) has rows dated BEFORE joining: they must still show and count.
  { ...row('2026-10-07', 'present', 8, '09:00:00', '17:00:00'), employee_id: 12, notes: 'pre-join note' },
  { ...row('2026-09-15', 'present', 7, '10:00:00', '17:00:00'), employee_id: 12 },
  // A Sunday after joining: listed as a weekly off (not counted), so section 5's totals stay as they are.
  { ...row('2026-10-18', 'present', 4, '10:00:00', '14:00:00'), employee_id: 12, notes: 'First week induction.' },
  { ...row('2026-10-01', 'present', 8, '09:00:00', '17:00:00'), employee_id: 11, notes: 'Hana private note' }, // same date, other employee
];

const HOLIDAY_COLUMN_SELECTED_DIRECTLY = /,\s*(holiday_)?name\s+FROM\s+company_holidays/i;

let writes = 0;
const prisma = (await import('./config/db.js')).default as any;
prisma.$executeRawUnsafe = async () => { writes++; return 0; };
prisma.$queryRawUnsafe = async (sql: string, ...args: any[]): Promise<any[]> => {
  if (sql.includes('FROM users')) {
    const role = users.get(Number(args[0]));
    return role ? [{ id: Number(args[0]), role, status: 'active', must_change_password: false }] : [];
  }
  if (sql.includes('FROM roles')) {
    const p = rolePermissions.get(String(args[0]));
    return p ? [{ permissions: p }] : [];
  }
  if (sql.includes('FROM employees e') && sql.includes('e.id = $1')) return employees.filter((e) => e.id === Number(args[0]));
  if (sql.includes('FROM employees e') && sql.includes('e.user_id = $1')) return employees.filter((e) => e.user_id === Number(args[0]));
  if (sql.includes('AS note') && sql.includes('FROM attendance a') && sql.includes('a.employee_id = $1')) {
    // The HR-notes query: this employee, this range, non-blank notes only.
    return attendance
      .filter((r) => r.employee_id === Number(args[0]) && r.date_ymd >= args[1] && r.date_ymd <= args[2] && (r.notes ?? '').trim() !== '')
      .map((r) => ({ d: r.date_ymd, note: r.notes }));
  }
  if (sql.includes('FROM attendance a') && sql.includes('a.employee_id = $1')) {
    return attendance.filter((r) => r.employee_id === Number(args[0]) && r.date_ymd >= args[1] && r.date_ymd <= args[2]);
  }
  if (sql.includes('FROM company_holidays')) {
    // company_holidays has drifted: production's column is holiday_name, the dev DB's
    // is name. Selecting either one directly fails (42703) on the other shape; emulate
    // that so the monthly view's 500 in production can't come back.
    if (HOLIDAY_COLUMN_SELECTED_DIRECTLY.test(sql)) throw Object.assign(new Error('column "name" does not exist'), { code: '42703' });
    return holidays.filter((h) => !(sql.includes('is_optional = false') && h.optional) && h.d >= args[0] && h.d <= args[1]);
  }
  if (sql.includes('FROM leaves')) return [];
  throw new Error(`selfcheck: unstubbed query: ${sql}`);
};

const hrRoutes = (await import('./routes/hr.routes.js')).default;
const { issueToken } = await import('./utils/authToken.js');
const { buildMyAttendance, summarizeMyAttendance } = await import('./controllers/hr/attendance.controller.js');
const { todayIST } = await import('./services/attendanceAnalytics.service.js');

const app = express();
app.use(express.json());
app.use('/api/hr', hrRoutes); // mounted as routes/index.ts mounts it
const httpServer = createServer(app);
await new Promise<void>((r) => httpServer.listen(0, r));
const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

async function get(path: string, userId?: number): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, { headers: userId ? { Authorization: `Bearer ${issueToken(userId)}` } : {} });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const monthly = (q: string, userId?: number) => get(`/api/hr/attendance/monthly?${q}`, userId);

// ── 1. permission gate ────────────────────────────────────────────────────
{
  ok((await monthly('employeeId=10&month=2026-10')).status === 401, '1a no token → 401');
  ok((await monthly('employeeId=10&month=2026-10', 5)).status === 403, '1b a user without hr.attendance.view → 403');
  const other = await monthly('employeeId=11&month=2026-10', 3);
  ok(other.status === 403 && !JSON.stringify(other.body).includes('Hana'), '1c staff (legacy hr.attendance write key only) cannot read another employee → 403, nothing leaked');
  ok((await monthly('employeeId=10&month=2026-10', 3)).status === 403, '1d …nor their own through this HR endpoint (self view is /attendance/me)');
  ok((await monthly('employeeId=10&month=2026-10', 2)).status === 200, '1e hr.attendance.view → 200');
  ok((await monthly('employeeId=10&month=2026-10', 1)).status === 200, '1f global admin bypass → 200');
  ok((await monthly('employeeId=10&month=2026-10', 4)).status === 200, '1g hr.view passes through the existing hrGrants bridge, exactly like GET /attendance');
  ok((await get('/api/hr/attendance', 3)).status === 403, '1h same gate as GET /attendance: staff is refused there too');
}

// ── 2. month bounds + input validation ────────────────────────────────────
{
  for (const q of ['employeeId=10&month=2026-13', 'employeeId=10&month=2026-1', 'employeeId=10&month=abc', 'employeeId=10&month=2999-01', 'month=2026-10', 'employeeId=-3&month=2026-10', 'employeeId=x&month=2026-10']) {
    ok((await monthly(q, 2)).status === 400, `2 ${q} → 400`);
  }
  ok((await monthly('employeeId=999&month=2026-10', 2)).status === 404, '2b unknown employee → 404');

  const today = todayIST();
  const cur = await monthly('employeeId=10', 2);
  const [y, m] = today.split('-').map(Number);
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  ok(cur.status === 200 && cur.body.month === today.slice(0, 7) && cur.body.days.length === dim, '2c month defaults to the current month and lists every date of it');
  const after = cur.body.days.filter((d: any) => d.date > today);
  ok(after.every((d: any) => ['future', 'weekly_off', 'holiday'].includes(d.kind) && d.attendance === null), '2d days after today are future / off — never counted, never Absent');
  ok(cur.body.summary.upcoming === after.filter((d: any) => d.kind === 'future').length, '2e …and counted only as "upcoming"');
}

// ── 3. every date labelled; missing ≠ recorded absent ─────────────────────
{
  const r = await monthly('employeeId=10&month=2026-10', 2);
  const days: any[] = r.body.days;
  const at = (d: string) => days.find((x) => x.date === d);
  ok(days.length === 31 && days[0].date === '2026-10-01' && days[0].dow === 4 && days[30].date === '2026-10-31', '3a all 31 dates, Oct 1 is a Thursday');
  ok(at('2026-10-02').kind === 'holiday' && at('2026-10-02').holiday === 'Gandhi Jayanti' && at('2026-10-02').attendance === null, '3b company holiday labelled with its name; its record is not counted');
  ok(['2026-10-04', '2026-10-11', '2026-10-18', '2026-10-25'].every((d) => at(d).kind === 'weekly_off') && at('2026-10-04').attendance === null, '3c Sundays are weekly offs (even the one with a record)');
  ok(at('2026-10-05').kind === 'recorded' && at('2026-10-05').attendance.status === 'absent', '3d a recorded Absent stays "recorded" with status absent');
  ok(at('2026-10-09').kind === 'no_record' && at('2026-10-09').attendance === null, '3e a working day with no row is "no_record", not a recorded Absent');
  ok(at('2026-10-20').kind === 'no_record' && at('2026-10-20').holiday === null, '3f an optional holiday is a normal working day');
  ok(at('2026-10-01').attendance.check_in === '09:00 AM' && at('2026-10-01').attendance.check_out === '05:00 PM' && at('2026-10-03').attendance.work_hours === 7.5, '3g check-in/out in 12h form and stored work_hours');

  const s = r.body.summary;
  ok(s.workingDays === 26 && s.present === 2 && s.absent === 21 && s.noRecord === 20 && s.halfDay === 2 && s.fullDayLeave === 1 && s.lateMarks === 1, '3h totals: 26 working days, 2 present, 21 absent (20 with no record), 2 half day, 1 leave, 1 late');
  ok(s.holidays === 1 && s.weeklyOffs === 4 && s.upcoming === 0 && s.totalHours === 23.25, '3i 1 holiday, 4 weekly offs, 23.25 h');

  // ── 4. totals == summarizeMyAttendance == the My Attendance page ──────
  const pick = (x: any) => JSON.stringify([x.workingDays, x.present, x.absent, x.halfDay, x.fullDayLeave, x.lateMarks, x.totalHours, x.attendancePct]);
  const report = await buildMyAttendance(10, '2026-10-01', '2026-10-31');
  ok(pick(s) === pick(summarizeMyAttendance(report.daily)) && pick(s) === pick(report.summary), '4a summary equals summarizeMyAttendance(buildMyAttendance(...).daily)');
  const me = await get('/api/hr/attendance/me?startDate=2026-10-01&endDate=2026-10-31', 3);
  ok(me.status === 200 && pick(me.body.summary) === pick(s), '4b …and equals the employee\'s own My Attendance page for the same month');
  ok(me.body.daily.filter((d: any) => !d.recorded).length === s.noRecord, '4c My Attendance rows carry the same recorded flag');
  ok(days.filter((d) => d.kind === 'recorded' || d.kind === 'no_record').length === s.workingDays, '4d counted days in the grid == workingDays');
}

// ── 5. join date: nothing before it is shown or counted ───────────────────
// Employee 12 joins 2026-10-14 and has rows dated 2026-10-07 and 2026-09-15.
{
  const r = await monthly('employeeId=12&month=2026-10', 2);
  const s = r.body.summary;
  const days = r.body.days;
  ok(r.status === 200 && r.body.notJoined === false && days[0]?.date === '2026-10-14' && days.length === 18 && days.at(-1)?.date === '2026-10-31',
    '5a the joining month starts at the join date (Oct 14-31, 18 days)');
  ok(!days.some((d: any) => d.date < '2026-10-14'), '5b no date before joining is listed (not the Oct 7 record, not the Oct 2 holiday)');
  ok(s.workingDays === 16 && s.absent === 16 && s.present === 0 && s.totalHours === 0 && s.holidays === 0 && s.weeklyOffs === 2,
    '5c the pre-join record is not counted (16 working days, 0 present, 0 h)');
  const sep = await monthly('employeeId=12&month=2026-09', 2);
  ok(sep.status === 200 && sep.body.notJoined === true && sep.body.days.length === 0
    && sep.body.summary.workingDays === 0 && sep.body.summary.present === 0 && sep.body.summary.totalHours === 0,
    '5d a month entirely before joining: notJoined, no days, nothing counted (its Sep 15 record ignored)');
  const nov = await monthly('employeeId=12&month=2026-11', 2);
  ok(nov.status === 200 && nov.body.notJoined === false && nov.body.days[0]?.date === '2026-11-01' && nov.body.days.length === 30,
    '5e a month after joining lists every date');
}

// ── 7. December 2026 (the production 500: holiday query vs drifted column) ──
{
  const dec = await monthly('employeeId=10&month=2026-12', 2);
  ok(dec.status === 200 && dec.body.notJoined === false && dec.body.days.length === 31 && dec.body.days[0]?.date === '2026-12-01',
    '7a December 2026 returns 200 with every date (holiday query works on the production column name)');
  const decNew = await monthly('employeeId=12&month=2026-12', 2);
  ok(decNew.status === 200 && decNew.body.days.length === 31, '7b December 2026 for an employee who joined earlier (Oct 14) lists the full month');
}

// ── 8. HR Notes (attendance.notes) against the right employee and date ──
{
  const r = await monthly('employeeId=10&month=2026-10', 2);
  const at = (d: string) => r.body.days.find((x: any) => x.date === d);
  ok(at('2026-10-01').note === 'Client visit in the afternoon.', '8a a recorded day shows its HR Note');
  ok(at('2026-10-03').note === LONG_NOTE, '8b a long multi-line note arrives complete and unchanged');
  ok(at('2026-10-06').note === null && at('2026-10-09').note === null && at('2026-10-05').note === null,
    '8c no note, no row, or a blank note → null (the UI shows —)');
  ok(at('2026-10-04').note === 'Worked Sunday for the release.', '8d a note on a weekly-off record stays on its own date');
  ok(r.body.days.filter((d: any) => d.note).length === 3, '8e exactly the three non-blank October notes: one per date, none duplicated');
  ok(!JSON.stringify(r.body).includes('Hana private note') && !JSON.stringify(r.body).includes('September note'),
    "8f no other employee's note and no note outside the month");
  const hana = await monthly('employeeId=11&month=2026-10', 2);
  ok(hana.body.days.find((d: any) => d.date === '2026-10-01')?.note === 'Hana private note' && !JSON.stringify(hana.body).includes('Client visit'),
    "8g same date, other employee → that employee's own note only");
  const joiner = await monthly('employeeId=12&month=2026-10', 2);
  ok(joiner.body.days.find((d: any) => d.date === '2026-10-18')?.note === 'First week induction.' && !JSON.stringify(joiner.body).includes('pre-join note'),
    "8h joining month: notes from the join date on; a pre-join row's note is never shown");
  const sep = await monthly('employeeId=12&month=2026-09', 2);
  ok(sep.status === 200 && sep.body.notJoined === true && sep.body.days.length === 0, '8i not-joined month → no days, so no notes');
  const s = r.body.summary;
  ok(s.workingDays === 26 && s.present === 2 && s.absent === 21 && s.totalHours === 23.25, '8j summary unchanged by notes');
  const refused = await monthly('employeeId=10&month=2026-10', 3);
  ok(refused.status === 403 && !JSON.stringify(refused.body).includes('Client visit'), '8k without hr.attendance.view → 403, no note leaked');
  const me = await get('/api/hr/attendance/me?startDate=2026-10-01&endDate=2026-10-31', 3);
  ok(me.status === 200 && !JSON.stringify(me.body).includes('Client visit'), "8l the employee's own My Attendance still does not expose HR Notes");
}

ok(writes === 0, '6 the endpoint never writes');

httpServer.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
