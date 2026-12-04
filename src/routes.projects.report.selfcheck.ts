/**
 * Runnable check for GET /projects/report (consolidated Projects Overview PDF data).
 *   npx tsx src/routes.projects.report.selfcheck.ts
 *
 * Drives the REAL /projects router (authenticate → checkPermission → controller)
 * over HTTP with a stubbed DB. Covers: visibility scope identical to GET /projects
 * (members see only their projects, Admin/SuperAdmin see all), only the ERP system
 * account hidden from assignees (by its seeded email, never by role or name),
 * "Name (Designation)" from project_designation, query params never narrow the set,
 * one DB query per request (no N+1), nulls not fabricated, project.view required,
 * Completed / Planning / Cancelled projects (incl. synonyms like 'done', 'planned',
 * 'canceled', and archived ones) excluded while every other status stays (archived
 * too), reasons looked up only for included projects, and the
 * removed columns (description / category / startDate / updatedAt) never sent.
 */
process.env.AUTH_TOKEN_SECRET ||= 'projects-report-selfcheck-secret-0123456789abcdef';
process.env.NODE_ENV ||= 'test';

import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';

let failed = 0;
const ok = (cond: boolean, label: string, extra?: unknown) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}${extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ''}`); failed++; }
};

// Global roles. Names deliberately don't say "admin" for the admins and do for
// a developer — exclusion must come from the role, never the name.
const USERS: Record<number, { name: string; role: string; email?: string; designation?: string }> = {
  1: { name: 'admin', role: 'admin, Admin', email: 'admin@gmail.com' }, // the seeded ERP system account (dev's display name)
  2: { name: 'Manu', role: 'Developer', designation: 'Developer' },
  3: { name: 'Shareef', role: 'Senior Developer' },
  4: { name: 'ഡാനിഷ്', role: 'Developer' },
  5: { name: 'Boss', role: 'SuperAdmin' },
  6: { name: 'Admin Fan', role: 'Developer' },
  7: { name: 'Dual Hat', role: 'Developer, Admin', designation: 'Project Manager' },
  8: { name: 'Guest', role: 'Guest' },
  9: { name: 'Finisher', role: 'Developer' },
  10: { name: 'ERP Admin', role: 'Developer', email: 'erp.admin@gmail.com' }, // same display name, NOT the system account
  11: { name: 'Minhaj', role: 'Admin, admin, Developer', designation: 'Developer' }, // admin role, Developer designation
};
type P = { name: string; status: string; is_archived: boolean; description: string | null; category: string | null; startDate: string | null; endDate: string | null; members: number[] };
const PROJECTS: Record<string, P> = {
  one: { name: 'Solo', status: 'active', is_archived: false, description: 'd1', category: 'ERP', startDate: '2026-01-05', endDate: '2026-03-31', members: [1, 2, 10, 11] },
  two: { name: 'Pair', status: 'on-hold', is_archived: false, description: null, category: null, startDate: '2026-02-01', endDate: null, members: [1, 2, 3] },
  many: { name: 'Crew', status: 'delayed', is_archived: false, description: 'd3', category: 'CRM', startDate: null, endDate: null, members: [1, 5, 7, 2, 3, 4, 6] },
  adminOnly: { name: 'Empty', status: 'uat', is_archived: false, description: '', category: null, startDate: '2026-04-01', endDate: '2026-05-01', members: [1] },
  old: { name: 'Old', status: 'completed', is_archived: true, description: 'gone', category: null, startDate: null, endDate: null, members: [3] },
  shipped: { name: 'Shipped', status: 'done', is_archived: false, description: 'd6', category: 'ERP', startDate: null, endDate: '2026-02-01', members: [2, 9] },
  shelved: { name: 'Shelved', status: 'on-hold', is_archived: true, description: 'd7', category: null, startDate: null, endDate: null, members: [3] },
  risky: { name: 'Risky', status: 'at-risk', is_archived: false, description: null, category: null, startDate: null, endDate: null, members: [1] },
  // Excluded from the report like Completed: Planning and Cancelled, any spelling, archived or not.
  plan: { name: 'Plan', status: 'planning', is_archived: false, description: null, category: null, startDate: null, endDate: null, members: [2] },
  planned: { name: 'Planned', status: 'Planned', is_archived: false, description: null, category: null, startDate: null, endDate: null, members: [1] },
  dropped: { name: 'Dropped', status: 'canceled', is_archived: false, description: null, category: null, startDate: null, endDate: null, members: [2] },
  scrapped: { name: 'Scrapped', status: 'cancelled', is_archived: true, description: null, category: null, startDate: null, endDate: null, members: [3] },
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
let lastSelect: any = null;
Object.defineProperty(prisma, 'projects', {
  value: {
    // Returns EVERY column regardless of `select` — so the payload check below
    // proves the controller drops the removed fields itself.
    findMany: async ({ where, select }: any) => {
      findManyCalls++;
      lastWhere = where;
      lastSelect = select;
      const uid = where?.project_members?.some?.user_id;
      return Object.entries(PROJECTS)
        .filter(([, p]) => where === undefined || p.members.includes(uid))
        .map(([id, { members, ...p }]) => ({
          id, ...p, updatedAt: UPDATED,
          project_members: members.map((m) => ({
            user: { name: USERS[m].name, role: USERS[m].role, email: USERS[m].email ?? `user${m}@gmail.com`, project_designation: USERS[m].designation ?? null },
          })),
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
  { project_id: 'old', created_at: new Date('2026-06-04'), id: 7, metadata: { reason: 'completed secret' } },
  { project_id: 'adminOnly', created_at: new Date('2026-06-05'), id: 8, metadata: { reason: 'admin-only secret' } },
  { project_id: 'shipped', created_at: new Date('2026-06-06'), id: 9, metadata: { reason: 'done secret' } },
  { project_id: 'shelved', created_at: new Date('2026-06-07'), id: 10, metadata: { reason: '  Superseded by v2  ' } },
  { project_id: 'plan', created_at: new Date('2026-06-08'), id: 11, metadata: { reason: 'planning secret' } },
  { project_id: 'dropped', created_at: new Date('2026-06-08'), id: 12, metadata: { reason: 'cancelled secret' } },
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
  ok(dev.status === 200 && ids(dev) === 'many,one,two', 'developer → only own projects (not adminOnly / old; own "done", "planning", "canceled" projects excluded)');
  ok(lastWhere?.project_members?.some?.user_id === 2, 'membership scope applied in the query');
  ok(findManyCalls === 1, 'one DB query for the whole report (no N+1)');
  ok(ids(await get(3)) === 'many,shelved,two', 'archived on-hold project included; archived completed and archived cancelled ones excluded');

  // Admin / SuperAdmin → every project except Completed, Planning and Cancelled ones.
  const admin = await get(1);
  ok(admin.status === 200 && ids(admin) === 'adminOnly,many,one,risky,shelved,two' && lastWhere === undefined,
    'Admin → all projects except Completed ("completed", "done"), Planning ("planning", "Planned") and Cancelled ("canceled", "cancelled")');
  ok(ids(await get(5)) === 'adminOnly,many,one,risky,shelved,two', 'SuperAdmin → same set');
  ok([...new Set(admin.json.projects.map((p: any) => p.status))].sort().join(',') === 'active,at-risk,delayed,on-hold,uat',
    'every other status is still included: Active, Delayed, On Hold, UAT, At Risk');

  // Page filters never narrow the report.
  ok(ids(await get(2, '/report?search=Solo&status=active&category=ERP&page=2&limit=1')) === 'many,one,two',
    'search / status / category / pagination params ignored → full set');

  // Assignees — only the ERP system account hidden; "Name (Designation)"; sorted by name.
  const fmt = (id: number) => (USERS[id].designation ? `${USERS[id].name} (${USERS[id].designation})` : USERS[id].name);
  const sortedBy = (ids: number[]) => ids.sort((a, b) => USERS[a].name.localeCompare(USERS[b].name)).map(fmt).join('|');
  ok(row(admin, 'many')?.assignees?.join('|') === sortedBy([5, 7, 2, 3, 4, 6]),
    'only the ERP system account is hidden: SuperAdmin, "Developer, Admin" and Admin-named users listed; Malayalam name kept', row(admin, 'many')?.assignees);
  ok(row(admin, 'many').assignees.includes('Dual Hat (Project Manager)') && row(admin, 'many').assignees.includes('Boss'),
    'Admin-role member shows their designation; a member without one shows the name only');
  ok(row(admin, 'one')?.assignees?.join('|') === 'ERP Admin|Manu (Developer)|Minhaj (Developer)',
    'admin-role "Minhaj" listed as Developer; a user merely NAMED "ERP Admin" (different email) is not hidden; the real system account (named "admin") is', row(admin, 'one')?.assignees);
  ok(Array.isArray(row(admin, 'adminOnly')?.assignees) && row(admin, 'adminOnly').assignees.length === 0, 'project whose only member is the ERP system account → no assignees');
  ok(row(admin, 'two')?.assignees?.join('|') === 'Manu (Developer)|Shareef', 'designation shown where set; plain name where not');
  ok(!JSON.stringify(admin.json).includes('@gmail.com'), 'no member emails in the payload');

  // Fields come from the record; missing values stay null (the PDF prints "Not set").
  const one = row(admin, 'one');
  ok(one?.name === 'Solo' && one.status === 'active' && one.endDate === '2026-03-31' && one.is_archived === false,
    'name / status / due date / is_archived from the record');
  ok(row(admin, 'two')?.endDate === null, 'missing due date → null');
  ok(row(admin, 'shelved')?.is_archived === true && row(admin, 'shelved')?.status === 'on-hold', 'is_archived passed through; archived project keeps its real status');
  ok(one && !('project_members' in one) && !JSON.stringify(admin.json).includes('"role"') && !JSON.stringify(admin.json).includes('project_designation'), 'no member roles / raw rows leaked');

  // Removed columns: never selected, never sent (the stub returns them anyway).
  const KEYS = 'assignees,endDate,id,is_archived,name,status,statusChangeReason';
  ok(admin.json.projects.every((p: any) => Object.keys(p).sort().join(',') === KEYS), `payload keys are exactly ${KEYS}`);
  ok(['description', 'category', 'startDate', 'updatedAt'].every((k) => !(k in lastSelect)), 'description / category / startDate / updatedAt not selected');

  // Status Change Reason = the LATEST transition's reason, scoped to visible projects.
  ok(row(admin, 'one')?.statusChangeReason === 'Client approved.', 'latest transition reason (not an older one)');
  ok(row(admin, 'two')?.statusChangeReason === null, 'latest transition without a reason → null (older reason never borrowed)');
  ok(row(admin, 'many')?.statusChangeReason === null, 'same timestamp → higher id is the latest');
  ok(row(admin, 'shelved')?.statusChangeReason === 'Superseded by v2', 'reason trimmed; archived non-completed project included');
  ok(row(admin, 'adminOnly')?.statusChangeReason === 'admin-only secret', 'admin sees reasons on every project');
  logCalls = 0;
  const devReport = await get(2);
  ok(logCalls === 1 && JSON.stringify([...lastLogWhere.project_id.in].sort()) === '["many","one","two"]',
    'reasons looked up in ONE query, only for the visible INCLUDED projects (own "done" project skipped)');
  ok(!JSON.stringify(devReport.json).includes('admin-only secret'), 'no reason from a project the caller cannot see');
  await get(1);
  ok(JSON.stringify([...lastLogWhere.project_id.in].sort()) === '["adminOnly","many","one","risky","shelved","two"]',
    'admin: excluded projects never queried for reasons');
  ok(['completed secret', 'done secret', 'planning secret', 'cancelled secret'].every((x) => !JSON.stringify(admin.json).includes(x)),
    'no reason from a completed / planning / cancelled project leaks');
  logCalls = 0;
  const finisher = await get(9);
  ok(finisher.status === 200 && finisher.json?.projects?.length === 0 && logCalls === 0,
    'only completed projects visible → empty report, no reason query');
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
