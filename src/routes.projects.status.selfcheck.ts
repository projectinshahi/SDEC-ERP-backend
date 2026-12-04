/**
 * Runnable check for PATCH /projects/:id/status (drag-and-drop / status dropdown).
 *   npx tsx src/routes.projects.status.selfcheck.ts
 *
 * Drives the REAL /projects router (authenticate → checkPermission → checkProjectRole
 * → controller) over HTTP with a stubbed DB. Covers: same guards as PUT /:id
 * (project.edit + project role admin/editor, global admins bypass, multi-role
 * "Developer, Admin"), server-side status validation (no fallback to Active),
 * status-only writes, archive/restore semantics shared with PUT, no-op on the
 * current status, and the status-change audit record.
 */
process.env.AUTH_TOKEN_SECRET ||= 'projects-status-selfcheck-secret-0123456789abcdef';
process.env.NODE_ENV ||= 'test';

import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';

let failed = 0;
const ok = (cond: boolean, label: string) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}`); failed++; }
};

const USERS: Record<number, string> = {
  1: 'Admin', 2: 'Developer', 3: 'Developer', 4: 'Developer', 5: 'SuperAdmin', 7: 'Developer, Admin', 8: 'Guest',
};
// Project roles: 2 = editor, 3 = viewer, 4 = not a member.
const MEMBERS: Record<string, Record<number, string>> = { p1: { 2: 'editor', 3: 'viewer' } };
type Row = { id: string; name: string; status: string; is_archived: boolean; status_before_archive: string | null; updatedAt: Date };
const db: Record<string, Row> = {};
const reset = () => {
  db.p1 = { id: 'p1', name: 'Test Project', status: 'active', is_archived: false, status_before_archive: null, updatedAt: new Date('2026-07-01T00:00:00Z') };
};

const prisma = (await import('./config/db.js')).default as any;
prisma.$queryRawUnsafe = async (sql: string, ...args: any[]): Promise<any[]> => {
  if (sql.includes('FROM users')) {
    const role = USERS[Number(args[0])];
    return role ? [{ id: Number(args[0]), role, status: 'active', must_change_password: false }] : [];
  }
  if (sql.includes('FROM roles')) return args[0] === 'Guest' ? [] : [{ permissions: ['project.view', 'project.edit'] }];
  throw new Error(`selfcheck: unstubbed query: ${sql.slice(0, 80)}`);
};
let updates: any[] = [];
let logs: any[] = [];
Object.defineProperty(prisma, 'projects', {
  value: {
    findUnique: async ({ where }: any) => (db[where.id] ? { ...db[where.id] } : null),
    update: async ({ where, data, select }: any) => {
      updates.push(data);
      Object.assign(db[where.id], data, { updatedAt: new Date('2026-07-02T00:00:00Z') });
      const row: any = { ...db[where.id], project_members: [], owner: null };
      // Honour `select` like Prisma does, so the response-shape check is real.
      return select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row;
    },
  },
  configurable: true, writable: true,
});
Object.defineProperty(prisma, 'project_members', {
  value: {
    findUnique: async ({ where }: any) => {
      const { project_id, user_id } = where.project_id_user_id;
      const role = MEMBERS[project_id]?.[user_id];
      return role ? { project_id, user_id, role } : null;
    },
  },
  configurable: true, writable: true,
});
Object.defineProperty(prisma, 'activity_logs', {
  value: { create: async ({ data }: any) => { logs.push(data); return data; } },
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
const send = async (userId: number | null, body: unknown, { id = 'p1', method = 'PATCH', path = '/status' } = {}) => {
  const res = await fetch(`${base}/${id}${method === 'PATCH' ? path : ''}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(userId ? { Authorization: `Bearer ${issueToken(userId)}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const fresh = () => { reset(); updates = []; logs = []; };

try {
  // Happy path: an editor member moves Active → On Hold. Only status fields are written.
  fresh();
  let r = await send(2, { status: 'on-hold', name: 'HACKED', members: [99] });
  ok(r.status === 200 && r.json?.data?.status === 'on-hold' && r.json.data.is_archived === false, 'editor member: Active → On Hold saved');
  ok(updates.length === 1 && JSON.stringify(Object.keys(updates[0]).sort()) === '["is_archived","status","status_before_archive"]',
    'only status / is_archived / status_before_archive written (name, members ignored)');
  ok(db.p1.name === 'Test Project', 'other fields untouched');
  ok(logs.length === 1 && logs[0].type === 'project_status_changed' && logs[0].description === 'changed project status: Active → On Hold'
    && logs[0].actor_user_id === 2 && logs[0].project_id === 'p1', 'status change audited: Active → On Hold by the actor');
  ok(r.json && !('project_members' in r.json.data) && Object.keys(r.json.data).sort().join(',') === 'id,is_archived,status,updatedAt',
    'response carries only id / status / is_archived / updatedAt');

  // Chained moves + stored spellings normalised to the canonical token.
  r = await send(2, { status: 'Completed' });
  ok(r.status === 200 && db.p1.status === 'completed', 'On Hold → Completed ("Completed" normalised to completed)');
  r = await send(2, { status: 'in progress' });
  ok(r.status === 200 && db.p1.status === 'active', 'Completed → Active via synonym "in progress"');

  // Same status → no write, no audit.
  updates = []; logs = [];
  r = await send(2, { status: 'active' });
  ok(r.status === 200 && r.json?.unchanged === true && updates.length === 0 && logs.length === 0, 'same status → 200 unchanged, nothing written or logged');

  // Archive / restore semantics (shared with PUT).
  fresh();
  db.p1.status = 'on-hold';
  r = await send(2, { status: 'archived' });
  ok(r.status === 200 && db.p1.is_archived === true && db.p1.status === 'archived' && db.p1.status_before_archive === 'on-hold',
    '→ Archived: is_archived=true, pre-archive status kept');
  r = await send(2, { status: 'archived' });
  ok(r.json?.unchanged === true && db.p1.status_before_archive === 'on-hold', 'archived again → no-op, pre-archive status not clobbered');
  r = await send(2, { status: 'planning' });
  ok(r.status === 200 && db.p1.is_archived === false && db.p1.status === 'planning' && db.p1.status_before_archive === null,
    'Archived → Planning: un-archived, pre-archive status cleared');
  fresh();
  db.p1.is_archived = true; // legacy row: archived flag with a non-archived status string
  r = await send(2, { status: 'archived' });
  ok(r.json?.unchanged === true, 'is_archived row counts as Archived (same bucket rule as the tabs)');

  // Validation — never falls back to Active.
  fresh();
  for (const bad of [{ status: 'bogus' }, {}, { status: 42 }, { status: '' }]) {
    r = await send(2, bad);
    ok(r.status === 400 && updates.length === 0, `invalid status ${JSON.stringify(bad)} → 400, nothing written`);
  }
  ok((await send(1, { status: 'delayed' }, { id: 'nope' })).status === 404, 'unknown project → 404 (global admin past the role guard)');

  // Authorization — identical to PUT /:id.
  fresh();
  ok((await send(3, { status: 'delayed' })).status === 403, 'viewer member → 403');
  ok((await send(4, { status: 'delayed' })).status === 403, 'non-member developer → 403');
  ok((await send(8, { status: 'delayed' })).status === 403, 'role without project.edit → 403');
  ok((await send(null, { status: 'delayed' })).status === 401, 'no token → 401');
  ok(updates.length === 0 && db.p1.status === 'active', 'no rejected request changed anything');
  ok((await send(1, { status: 'delayed' })).status === 200, 'global Admin (non-member) → allowed, as for PUT');
  ok((await send(5, { status: 'at-risk' })).status === 200, 'SuperAdmin (non-member) → allowed');
  ok((await send(7, { status: 'cancelled' })).status === 200 && db.p1.status === 'cancelled', 'multi-role "Developer, Admin" → admin bypass');

  // PUT /:id (Edit modal) still applies the same archive rules after the shared-helper refactor.
  fresh();
  db.p1.status = 'delayed';
  r = await send(2, { name: 'Test Project', startDate: '2026-01-01', status: 'archived' }, { method: 'PUT' });
  ok(r.status === 200 && updates[0]?.is_archived === true && updates[0]?.status === 'archived' && updates[0]?.status_before_archive === 'delayed',
    'PUT → archived: is_archived + pre-archive status, unchanged behaviour');
  r = await send(2, { name: 'Test Project', startDate: '2026-01-01', status: 'active' }, { method: 'PUT' });
  ok(r.status === 200 && updates[1]?.is_archived === false && updates[1]?.status_before_archive === null, 'PUT → active: un-archived, pre-archive cleared');
} finally {
  server.close();
}

if (failed) {
  console.error(`\n${failed} project status endpoint check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll project status endpoint checks passed');
