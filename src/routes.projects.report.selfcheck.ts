/**
 * Runnable check for GET /projects/report (consolidated Projects Overview PDF data).
 *   npx tsx src/routes.projects.report.selfcheck.ts
 *
 * Drives the REAL /projects router (authenticate → checkPermission → controller)
 * over HTTP with a stubbed DB. Covers: visibility scope identical to GET /projects
 * (members see only their projects, Admin/SuperAdmin see all), admin exclusion by
 * ROLE (incl. multi-role "Developer, Admin"), query params never narrow the set,
 * one DB query per request (no N+1), nulls not fabricated, project.view required.
 */
process.env.AUTH_TOKEN_SECRET ||= 'projects-report-selfcheck-secret-0123456789abcdef';
process.env.NODE_ENV ||= 'test';

import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';

let failed = 0;
const ok = (cond: boolean, label: string) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}`); failed++; }
};

// Global roles. Names deliberately don't say "admin" for the admins and do for
// a developer — exclusion must come from the role, never the name.
const USERS: Record<number, { name: string; role: string }> = {
  1: { name: 'Root', role: 'Admin' },
  2: { name: 'Manu', role: 'Developer' },
  3: { name: 'Shareef', role: 'Senior Developer' },
  4: { name: 'ഡാനിഷ്', role: 'Developer' },
  5: { name: 'Boss', role: 'SuperAdmin' },
  6: { name: 'Admin Fan', role: 'Developer' },
  7: { name: 'Dual Hat', role: 'Developer, Admin' },
  8: { name: 'Guest', role: 'Guest' },
};
type P = { name: string; status: string; is_archived: boolean; description: string | null; category: string | null; startDate: string | null; endDate: string | null; members: number[] };
const PROJECTS: Record<string, P> = {
  one: { name: 'Solo', status: 'active', is_archived: false, description: 'd1', category: 'ERP', startDate: '2026-01-05', endDate: '2026-03-31', members: [1, 2] },
  two: { name: 'Pair', status: 'on-hold', is_archived: false, description: null, category: null, startDate: '2026-02-01', endDate: null, members: [1, 2, 3] },
  many: { name: 'Crew', status: 'delayed', is_archived: false, description: 'd3', category: 'CRM', startDate: null, endDate: null, members: [1, 5, 7, 2, 3, 4, 6] },
  adminOnly: { name: 'Empty', status: 'planning', is_archived: false, description: '', category: null, startDate: '2026-04-01', endDate: '2026-05-01', members: [1, 5] },
  old: { name: 'Old', status: 'completed', is_archived: true, description: 'gone', category: null, startDate: null, endDate: null, members: [3] },
};
const UPDATED = new Date('2026-07-08T10:00:00.000Z');

const prisma = (await import('./config/db.js')).default as any;
prisma.$queryRawUnsafe = async (sql: string, ...args: any[]): Promise<any[]> => {
  if (sql.includes('FROM users')) {
    const u = USERS[Number(args[0])];
    return u ? [{ id: Number(args[0]), role: u.role, status: 'active', must_change_password: false }] : [];
  }
  if (sql.includes('FROM roles')) return args[0] === 'Guest' ? [] : [{ permissions: ['project.view'] }];
  throw new Error(`selfcheck: unstubbed query: ${sql.slice(0, 80)}`);
};
let findManyCalls = 0;
let lastWhere: any = 'unset';
Object.defineProperty(prisma, 'projects', {
  value: {
    findMany: async ({ where }: any) => {
      findManyCalls++;
      lastWhere = where;
      const uid = where?.project_members?.some?.user_id;
      return Object.entries(PROJECTS)
        .filter(([, p]) => where === undefined || p.members.includes(uid))
        .map(([id, { members, ...p }]) => ({
          id, ...p, updatedAt: UPDATED,
          project_members: members.map((m) => ({ user: { name: USERS[m].name, role: USERS[m].role } })),
        }));
    },
    findUnique: async () => { throw new Error('per-project lookup — would be N+1'); },
  },
  configurable: true, writable: true,
});
// Status transitions (newest last here; the stub sorts like the real query).
const MAL_REASON = 'ക്ലയന്റ് അംഗീകാരം കാത്തിരിക്കുന്നു';
const LOGS = [
  { project_id: 'one', created_at: new Date('2026-06-01'), id: 1, metadata: { reason: 'old reason' } },
  { project_id: 'one', created_at: new Date('2026-06-02'), id: 2, metadata: { fromStatus: 'on-hold', toStatus: 'active', reason: 'Client approved.' } },
  { project_id: 'two', created_at: new Date('2026-06-01'), id: 3, metadata: { reason: 'stale reason' } },
  { project_id: 'two', created_at: new Date('2026-06-03'), id: 4, metadata: { fromStatus: 'active', toStatus: 'on-hold', reason: null } },
  { project_id: 'many', created_at: new Date('2026-06-03'), id: 5, metadata: { reason: MAL_REASON } },
  { project_id: 'many', created_at: new Date('2026-06-03'), id: 6, metadata: null }, // same instant, newer id → wins
  { project_id: 'old', created_at: new Date('2026-06-04'), id: 7, metadata: { reason: '  Superseded by v2  ' } },
  { project_id: 'adminOnly', created_at: new Date('2026-06-05'), id: 8, metadata: { reason: 'admin-only secret' } },
];
let logCalls = 0;
let lastLogWhere: any = null;
Object.defineProperty(prisma, 'activity_logs', {
  value: {
    findMany: async ({ where }: any) => {
      logCalls++;
      lastLogWhere = where;
      return LOGS
        .filter((l) => where.project_id.in.includes(l.project_id) && where.type === 'project_status_changed')
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id)
        .map(({ project_id, metadata }) => ({ project_id, metadata }));
    },
  },
  configurable: true, writable: true,
});

const { issueToken } = await import('./utils/authToken.js');
const routes = (await import('./routes/project.routes.js')).default;
const app = express();
app.use(express.json());
app.use('/projects', routes);
const server = createServer(app);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/projects`;
const get = async (userId: number, path = '/report') => {
  const res = await fetch(base + path, { headers: { Authorization: `Bearer ${issueToken(userId)}` } });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const ids = (r: any) => (r.json?.projects || []).map((p: any) => p.id).sort().join(',');
const row = (r: any, id: string) => (r.json?.projects || []).find((p: any) => p.id === id);

try {
  // Scope — a developer gets exactly the projects they are a member of.
  findManyCalls = 0;
  const dev = await get(2);
  ok(dev.status === 200 && ids(dev) === 'many,one,two', 'developer → only own projects (not adminOnly / old)');
  ok(lastWhere?.project_members?.some?.user_id === 2, 'membership scope applied in the query');
  ok(findManyCalls === 1, 'one DB query for the whole report (no N+1)');
  ok(ids(await get(3)) === 'many,old,two', 'archived project included when the caller can see it');

  // Admin / SuperAdmin → every project.
  const admin = await get(1);
  ok(admin.status === 200 && ids(admin) === 'adminOnly,many,old,one,two' && lastWhere === undefined, 'Admin → all projects');
  ok(ids(await get(5)) === 'adminOnly,many,old,one,two', 'SuperAdmin → all projects');

  // Page filters never narrow the report.
  ok(ids(await get(2, '/report?search=Solo&status=active&category=ERP&page=2&limit=1')) === 'many,one,two',
    'search / status / category / pagination params ignored → full set');

  // Assignees — admin exclusion by ROLE; Unicode names kept; sorted.
  ok(row(admin, 'many')?.assignees?.join(',') === ['Admin Fan', 'Manu', 'Shareef', 'ഡാനിഷ്'].sort((a, b) => a.localeCompare(b)).join(','),
    'Admin / SuperAdmin / "Developer, Admin" excluded by ROLE; "Admin Fan" + Malayalam name kept');
  ok(Array.isArray(row(admin, 'adminOnly')?.assignees) && row(admin, 'adminOnly').assignees.length === 0, 'admin-only project → no assignees');
  ok(row(admin, 'two')?.assignees?.join(',') === 'Manu,Shareef', 'two developers');

  // Fields come from the record; missing values stay null (the PDF prints "Not set").
  const one = row(admin, 'one');
  ok(one?.name === 'Solo' && one.status === 'active' && one.category === 'ERP' && one.description === 'd1'
    && one.startDate === '2026-01-05' && one.endDate === '2026-03-31' && one.is_archived === false
    && one.updatedAt === UPDATED.toISOString(), 'name / status / category / description / dates / updatedAt from the record');
  const two = row(admin, 'two');
  ok(two?.endDate === null && two.description === null && two.category === null, 'missing due date / description / category → null');
  ok(row(admin, 'old')?.is_archived === true && row(admin, 'old')?.status === 'completed', 'is_archived passed through; archived project keeps its real status');
  ok(one && !('project_members' in one) && !JSON.stringify(admin.json).includes('"role"'), 'no member roles / raw rows leaked');

  // Access.
  // Status Change Reason = the LATEST transition's reason, scoped to visible projects.
  ok(row(admin, 'one')?.statusChangeReason === 'Client approved.', 'latest transition reason (not an older one)');
  ok(row(admin, 'two')?.statusChangeReason === null, 'latest transition without a reason → null (older reason never borrowed)');
  ok(row(admin, 'many')?.statusChangeReason === null, 'same timestamp → higher id is the latest');
  ok(row(admin, 'old')?.statusChangeReason === 'Superseded by v2', 'reason trimmed; archived project included');
  ok(row(admin, 'adminOnly')?.statusChangeReason === 'admin-only secret', 'admin sees reasons on every project');
  logCalls = 0;
  const devReport = await get(2);
  ok(logCalls === 1 && JSON.stringify([...lastLogWhere.project_id.in].sort()) === '["many","one","two"]',
    'reasons looked up in ONE query, only for the visible projects');
  ok(!JSON.stringify(devReport.json).includes('admin-only secret'), 'no reason from a project the caller cannot see');
  LOGS.splice(5, 1); // drop the null-metadata row → the Malayalam reason becomes the latest
  ok(row(await get(1), 'many')?.statusChangeReason === MAL_REASON, 'Malayalam reason passed through unchanged');

  ok((await get(8)).status === 403, 'user without project.view → 403');
  ok((await fetch(`${base}/report`)).status === 401, 'no token → 401');
} finally {
  server.close();
}

if (failed) {
  console.error(`\n${failed} projects report check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll projects report checks passed');
