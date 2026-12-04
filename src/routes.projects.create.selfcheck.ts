/**
 * Runnable check: project End Date (the report's Due Date) survives creation.
 *   npx tsx src/routes.projects.create.selfcheck.ts
 *
 * Regression for createProject silently dropping `endDate` (only Edit saved it).
 * Drives the REAL /projects router over HTTP with an in-memory stubbed DB:
 * create with / without / blank End Date, End < Start rejected (same rule and
 * message as Edit), edit still saves / clears it, and the Projects Overview report
 * (GET /projects/report) returns the stored date as the Due Date.
 */
process.env.AUTH_TOKEN_SECRET ||= 'projects-create-selfcheck-secret-0123456789abcdef';
process.env.NODE_ENV ||= 'test';

import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';

let failed = 0;
const ok = (cond: boolean, label: string) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}`); failed++; }
};

const USERS: Record<number, { name: string; email: string; role: string }> = {
  1: { name: 'Admin', email: 'admin@example.test', role: 'Admin' },
  2: { name: 'Manu', email: 'manu@example.test', role: 'Project Manager' },
  3: { name: 'Shareef', email: 'shareef@example.test', role: 'Developer' },
  4: { name: 'Danish', email: 'danish@example.test', role: 'Developer' },
};
const PERMS = ['project.view', 'project.create', 'project.edit'];

// In-memory projects table: only what createProject / updateProject / the report touch.
const rows = new Map<string, any>();
let seq = 0;
const withUsers = (p: any) => p && ({
  ...p,
  owner: p.owner_id ? { id: p.owner_id, ...USERS[p.owner_id] } : null,
  project_members: p.members.map((m: any) => ({ ...m, project_id: p.id, user: { id: m.user_id, ...USERS[m.user_id] } })),
});

const prisma = (await import('./config/db.js')).default as any;
prisma.$queryRawUnsafe = async (sql: string, ...args: any[]): Promise<any[]> => {
  if (sql.includes('FROM users')) {
    const u = USERS[Number(args[0])];
    return u ? [{ id: Number(args[0]), role: u.role, status: 'active', must_change_password: false }] : [];
  }
  if (sql.includes('FROM roles')) return [{ permissions: PERMS }];
  throw new Error(`selfcheck: unstubbed query: ${sql.slice(0, 80)}`);
};
const stub = (name: string, value: any) => Object.defineProperty(prisma, name, { value, configurable: true, writable: true });
stub('projects', {
  create: async ({ data }: any) => {
    const { project_members, ...cols } = data;
    const row = { ...cols, id: `${cols.id}-${++seq}`, is_archived: false, members: project_members.create };
    rows.set(row.id, row);
    return withUsers(row);
  },
  findUnique: async ({ where }: any) => withUsers(rows.get(where.id)) ?? null,
  findMany: async ({ where }: any) => [...rows.values()]
    .filter((p) => !where || p.members.some((m: any) => m.user_id === where.project_members.some.user_id))
    .map(withUsers),
  update: async ({ where, data }: any) => {
    const { project_members, ...cols } = data;
    const row = { ...rows.get(where.id), ...cols };
    rows.set(row.id, row);
    return withUsers(row);
  },
});
stub('project_members', {
  findUnique: async ({ where }: any) => {
    const { project_id, user_id } = where.project_id_user_id;
    const m = rows.get(project_id)?.members.find((x: any) => x.user_id === user_id);
    return m ? { project_id, user_id, role: m.role } : null;
  },
});
stub('activity_logs', { create: async () => ({}), findMany: async () => [] });
// Interactive transactions (PUT saves its audit rows atomically) run on the same stubs.
(prisma as any).$transaction = async (fn: (tx: any) => Promise<unknown>) => fn(prisma);

const { issueToken } = await import('./utils/authToken.js');
const routes = (await import('./routes/project.routes.js')).default;
const app = express();
app.use(express.json());
app.use('/projects', routes);
const server = createServer(app);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/projects`;
const call = async (method: string, path: string, body?: any, userId = 2) => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${issueToken(userId)}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};
// This project's row in the consolidated report.
const reportRow = async (id: string) => (await call('GET', '/report')).json?.projects?.find((p: any) => p.id === id);
// Same shape the Create Project modal posts (ProjectFormData).
const form = (over: Record<string, any> = {}) => ({
  // 'active': Planning projects are left out of the report, which this check reads.
  name: 'Smrithi App', description: 'd', status: 'active', startDate: '2026-01-05', endDate: '2026-03-31', category: '',
  memberDetails: [{ userId: 3, role: 'editor', capacityPoints: 5 }, { userId: 4, role: 'viewer', capacityPoints: 0 }],
  ...over,
});

try {
  // 1 — Create WITH an End Date: stored, returned, and is the report's Due Date.
  const a = await call('POST', '/', form());
  const id = a.json?.data?.id;
  ok(a.status === 201 && rows.get(id)?.endDate === '2026-03-31', 'create with End Date → endDate persisted');
  ok(a.json?.data?.endDate === '2026-03-31', 'create response carries endDate');
  const rep = await reportRow(id);
  ok(rep?.endDate === '2026-03-31' && rep && !('startDate' in rep),
    'new project report → Due Date = stored End Date (Start Date no longer in the report)');
  ok(rep?.assignees?.join(',') === 'Danish,Manu,Shareef', 'report assignees = non-admin members');

  // Unrelated create behaviour unchanged.
  const r = rows.get(id);
  ok(r.status === 'active' && r.startDate === '2026-01-05' && r.name === 'Smrithi App', 'status / start / name stored as before');
  ok(r.members.find((m: any) => m.user_id === 2)?.role === 'admin', 'creator still added as project admin');
  ok(r.members.find((m: any) => m.user_id === 3)?.capacity_points === 5, 'member details stored as before');

  // 2 — Create WITHOUT an End Date (key absent, empty string): null, never invented.
  const b = await call('POST', '/', form({ endDate: undefined }));
  ok(b.status === 201 && rows.get(b.json?.data?.id)?.endDate === null, 'create without End Date → null');
  const c = await call('POST', '/', form({ endDate: '' }));
  ok(c.status === 201 && rows.get(c.json?.data?.id)?.endDate === null, 'create with blank End Date → null');
  ok((await reportRow(c.json?.data?.id))?.endDate === null, 'report of a project without End Date → null ("Not set")');

  // 3 — Same validation as Edit: End before Start → 400, nothing written.
  const before = rows.size;
  const d = await call('POST', '/', form({ startDate: '2026-05-01', endDate: '2026-04-30' }));
  ok(d.status === 400 && d.json?.message === 'End date must be on or after start date' && rows.size === before,
    'End Date before Start Date → 400 (same message as Edit), no project created');
  ok((await call('POST', '/', form({ startDate: '2026-05-01', endDate: '2026-05-01' }))).status === 201, 'End Date = Start Date allowed');
  // No Start Date given → defaults to today, End Date is checked against that stored default.
  ok((await call('POST', '/', form({ startDate: '', endDate: '2000-01-01' }))).status === 400, 'no Start Date + past End Date → 400');
  const e = await call('POST', '/', form({ startDate: '', endDate: '2999-12-31' }));
  ok(e.status === 201 && rows.get(e.json?.data?.id)?.endDate === '2999-12-31', 'no Start Date + future End Date → stored');

  // 4 — Edit (existing flow) still saves, changes and clears the End Date.
  const editBody = (endDate: string) => ({ name: 'Smrithi App', description: 'd', status: 'active', startDate: '2026-01-05', endDate });
  const f = await call('PUT', `/${id}`, editBody('2026-06-30'));
  ok(f.status === 200 && rows.get(id).endDate === '2026-06-30', 'edit changes End Date');
  ok((await reportRow(id))?.endDate === '2026-06-30', 'report follows the edited End Date');
  ok((await call('PUT', `/${id}`, editBody('2025-12-31'))).status === 400 && rows.get(id).endDate === '2026-06-30',
    'edit End < Start → 400, stored date untouched');
  ok((await call('PUT', `/${id}`, editBody(''))).status === 200 && rows.get(id).endDate === null, 'edit clears End Date → null');
  ok(rows.get(id).members.length === 3, 'edit without members leaves membership untouched');
} finally {
  server.close();
}

if (failed) {
  console.error(`\n${failed} project create check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll project create/edit End Date checks passed');
