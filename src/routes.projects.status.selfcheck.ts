/**
 * Runnable check for PATCH /projects/:id/status (drag-and-drop / status dropdown).
 *   npx tsx src/routes.projects.status.selfcheck.ts
 *
 * Drives the REAL /projects router (authenticate → checkPermission → checkProjectRole
 * → controller) over HTTP with a stubbed DB. Covers: same guards as PUT /:id
 * (project.edit + project role admin/editor, global admins bypass, multi-role
 * "Developer, Admin"), server-side status validation (no fallback to Active; the
 * retired On Track / Archived values are rejected; UAT accepted), status-only
 * writes, the optional reason stored in the audit row's metadata, atomicity (a
 * failed audit insert rolls the status back), the race guard (409), no-op on the
 * current status, the Edit modal (PUT) reason path, and Archive/Restore as a flag
 * that never changes the status.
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
let updates: any[] = [];   // data passed to projects.update / updateMany
let logs: any[] = [];
let failLog = false;       // make the next activity_logs.create throw
let raceNext = false;      // make the next conditional update find the status already changed
const stamp = () => new Date('2026-07-02T00:00:00Z');
Object.defineProperty(prisma, 'projects', {
  value: {
    findUnique: async ({ where }: any) => (db[where.id] ? { ...db[where.id] } : null),
    findUniqueOrThrow: async ({ where, select }: any) => {
      const row: any = { ...db[where.id] };
      return select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row;
    },
    updateMany: async ({ where, data }: any) => {
      const row = db[where.id];
      if (raceNext) { raceNext = false; return { count: 0 }; }
      if (!row || row.status !== where.status) return { count: 0 };
      updates.push(data);
      Object.assign(row, data, { updatedAt: stamp() });
      return { count: 1 };
    },
    update: async ({ where, data, select }: any) => {
      const { project_members, ...scalars } = data;
      updates.push(data);
      Object.assign(db[where.id], scalars, { updatedAt: stamp() });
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
  value: {
    create: async ({ data }: any) => {
      if (failLog) { failLog = false; throw new Error('simulated audit insert failure'); }
      logs.push(data);
      return data;
    },
  },
  configurable: true, writable: true,
});
// Interactive transaction: the callback gets the same stubbed client; on throw,
// everything it wrote is rolled back (rows and logs), like Postgres would.
prisma.$transaction = async (fn: (tx: any) => Promise<unknown>) => {
  const snap = JSON.stringify(db), logCount = logs.length, updCount = updates.length;
  try { return await fn(prisma); } catch (e) {
    const back = JSON.parse(snap);
    for (const k of Object.keys(back)) db[k] = { ...back[k], updatedAt: new Date(back[k].updatedAt) };
    logs.length = logCount; updates.length = updCount;
    throw e;
  }
};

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
// Fresh read (TS would otherwise keep narrowing db.p1 fields across the awaited requests).
const p1 = (): Row => db.p1;
const fresh = () => { reset(); updates = []; logs = []; failLog = false; raceNext = false; };
const edit = (body: object) => send(2, { name: 'Test Project', startDate: '2026-01-01', ...body }, { method: 'PUT' });

try {
  // Happy path: an editor member moves Active → On Hold WITH a reason. Only status is written.
  fresh();
  let r = await send(2, { status: 'on-hold', reason: '  Waiting for client approval.  ', name: 'HACKED', members: [99], is_archived: true });
  ok(r.status === 200 && r.json?.data?.status === 'on-hold' && r.json.data.is_archived === false, 'editor member: Active → On Hold saved');
  ok(updates.length === 1 && JSON.stringify(Object.keys(updates[0])) === '["status"]', 'only status written (name, members, is_archived ignored)');
  ok(db.p1.name === 'Test Project' && db.p1.is_archived === false, 'other fields untouched');
  ok(logs.length === 1 && logs[0].type === 'project_status_changed' && logs[0].description === 'changed project status: Active → On Hold'
    && logs[0].actor_user_id === 2 && logs[0].project_id === 'p1', 'status change audited: Active → On Hold by the actor');
  ok(JSON.stringify(logs[0].metadata) === JSON.stringify({ fromStatus: 'active', toStatus: 'on-hold', reason: 'Waiting for client approval.' }),
    'reason stored (trimmed) with from/to in the audit row metadata');
  ok(r.json && Object.keys(r.json.data).sort().join(',') === 'id,is_archived,reason,status,updatedAt' && r.json.data.reason === 'Waiting for client approval.',
    'response carries only id / status / is_archived / updatedAt / reason');

  // No reason (omitted, null, blank) → stored as null; UAT accepted.
  r = await send(2, { status: 'UAT' });
  ok(r.status === 200 && db.p1.status === 'uat' && logs[1]?.metadata?.reason === null && logs[1]?.metadata?.toStatus === 'uat',
    'On Hold → UAT without a reason: reason null');
  r = await send(2, { status: 'completed', reason: '   ' });
  ok(r.status === 200 && logs[2]?.metadata?.reason === null, 'blank reason → null');
  r = await send(2, { status: 'in progress', reason: null });
  ok(r.status === 200 && db.p1.status === 'active' && logs[3]?.metadata?.reason === null, 'Completed → Active via synonym "in progress", reason null');

  // Same status → no write, no audit.
  updates = []; logs = [];
  r = await send(2, { status: 'active', reason: 'ignored' });
  ok(r.status === 200 && r.json?.unchanged === true && updates.length === 0 && logs.length === 0, 'same status → 200 unchanged, nothing written or logged');

  // Atomicity: if the audit row can't be written, the status change is rolled back.
  fresh();
  failLog = true;
  r = await send(2, { status: 'delayed', reason: 'x' });
  ok(r.status === 500 && db.p1.status === 'active' && logs.length === 0, 'audit insert fails → 500, status NOT saved, no log');

  // Race: someone else changed the status between our read and our write → 409, nothing logged.
  fresh();
  raceNext = true;
  r = await send(2, { status: 'delayed' });
  ok(r.status === 409 && db.p1.status === 'active' && logs.length === 0, 'concurrent change → 409, nothing written or logged');

  // Validation — never falls back to Active; retired statuses rejected.
  fresh();
  for (const bad of [{ status: 'bogus' }, {}, { status: 42 }, { status: '' }, { status: 'on-track' }, { status: 'On Track' },
    { status: 'archived' }, { status: 'Archive' }, { status: 'delayed', reason: 42 }, { status: 'delayed', reason: 'x'.repeat(1001) }]) {
    r = await send(2, bad);
    ok(r.status === 400 && updates.length === 0 && logs.length === 0, `invalid ${JSON.stringify(bad).slice(0, 60)} → 400, nothing written`);
  }
  ok(/no longer a project status/.test((await send(2, { status: 'archived' })).json?.message || ''), 'retired status → clear message');
  ok((await send(2, { status: 'delayed', reason: 'x'.repeat(1000) })).status === 200, '1000-character reason accepted');
  ok((await send(1, { status: 'delayed' }, { id: 'nope' })).status === 404, 'unknown project → 404 (global admin past the role guard)');

  // Archive is a FLAG now: status changes never touch it, and archived projects keep their status.
  fresh();
  db.p1.is_archived = true;
  r = await send(2, { status: 'on-hold', reason: 'paused while archived' });
  ok(r.status === 200 && db.p1.status === 'on-hold' && db.p1.is_archived === true, 'archived project: status changes, archive flag kept');
  fresh();
  db.p1.status = 'archived'; db.p1.is_archived = true; // legacy row, not yet mapped: reads as Active
  r = await send(2, { status: 'active' });
  ok(r.json?.unchanged === true && db.p1.status === 'archived', 'legacy "archived" row reads as Active (no silent rewrite)');
  r = await send(2, { status: 'completed' });
  ok(r.status === 200 && db.p1.status === 'completed' && logs.at(-1)?.metadata?.fromStatus === 'active', 'legacy row → Completed (from Active)');

  // Authorization — identical to PUT /:id.
  fresh();
  ok((await send(3, { status: 'delayed' })).status === 403, 'viewer member → 403');
  ok((await send(4, { status: 'delayed' })).status === 403, 'non-member developer → 403');
  ok((await send(8, { status: 'delayed' })).status === 403, 'role without project.edit → 403');
  ok((await send(null, { status: 'delayed' })).status === 401, 'no token → 401');
  ok(updates.length === 0 && logs.length === 0 && db.p1.status === 'active', 'no rejected request changed anything');
  ok((await send(1, { status: 'delayed' })).status === 200, 'global Admin (non-member) → allowed, as for PUT');
  ok((await send(5, { status: 'at-risk' })).status === 200, 'SuperAdmin (non-member) → allowed');
  ok((await send(7, { status: 'cancelled' })).status === 200 && db.p1.status === 'cancelled', 'multi-role "Developer, Admin" → admin bypass');

  // PUT /:id (Edit Project modal).
  fresh();
  db.p1.status = 'delayed';
  r = await edit({ status: 'on-hold', statusReason: 'Client paused the work.' });
  const statusLog = logs.find((l) => l.type === 'project_status_changed');
  ok(r.status === 200 && db.p1.status === 'on-hold' && statusLog?.metadata?.reason === 'Client paused the work.'
    && statusLog?.metadata?.fromStatus === 'delayed' && logs.some((l) => l.type === 'project_updated'),
    'PUT status change: reason stored in metadata + "updated" row, one transaction');
  ok(updates.every((u) => !('is_archived' in u) && !('status_before_archive' in u)), 'PUT never touches the archive fields');
  logs = [];
  r = await edit({ status: 'on-hold', statusReason: 'ignored' });
  ok(r.status === 200 && !logs.some((l) => l.type === 'project_status_changed'), 'PUT without a status change → no status row');
  logs = [];
  r = await edit({ description: 'no status field' });
  ok(r.status === 200 && db.p1.status === 'on-hold' && !logs.some((l) => l.type === 'project_status_changed'), 'PUT without status → status unchanged');
  for (const bad of [{ status: 'archived' }, { status: 'on-track' }, { status: 'bogus' }, { status: 'uat', statusReason: 5 }]) {
    r = await edit(bad);
    ok(r.status === 400 && db.p1.status === 'on-hold', `PUT ${JSON.stringify(bad)} → 400, nothing written`);
  }
  failLog = true; logs = [];
  r = await edit({ status: 'uat', name: 'Renamed' });
  ok(r.status === 500 && db.p1.status === 'on-hold' && db.p1.name === 'Test Project' && logs.length === 0,
    'PUT: failed audit insert rolls back the status AND the other fields');

  // Archive / Restore: flag only, real status kept (project.delete + project admin; global admin here).
  fresh();
  db.p1.status = 'uat';
  r = await send(1, {}, { path: '/archive' });
  ok(r.status === 200 && p1().is_archived === true && p1().status === 'uat', 'Archive: flag set, status stays UAT');
  r = await send(1, {}, { path: '/restore' });
  ok(r.status === 200 && p1().is_archived === false && p1().status === 'uat', 'Restore: flag cleared, status stays UAT');
  fresh();
  Object.assign(db.p1, { status: 'archived', is_archived: true, status_before_archive: 'on-hold' }); // legacy, unmapped
  r = await send(1, {}, { path: '/restore' });
  ok(r.status === 200 && p1().is_archived === false && p1().status === 'on-hold', 'Restore of a legacy "archived" row → its pre-archive status');
  fresh();
  ok((await send(2, {}, { path: '/archive' })).status === 403 && p1().is_archived === false, 'editor member cannot archive (unchanged guard)');
} finally {
  server.close();
}

if (failed) {
  console.error(`\n${failed} project status endpoint check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll project status endpoint checks passed');
