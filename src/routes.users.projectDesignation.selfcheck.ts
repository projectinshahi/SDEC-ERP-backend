/**
 * Runnable check for managing users.project_designation through User Management.
 *   npx tsx src/routes.users.projectDesignation.selfcheck.ts
 *
 * Drives the REAL /users router (authenticate → checkPermission → controller) over
 * HTTP with a stubbed DB that records every write. Covers: a listed designation is
 * saved in its canonical spelling (any case); omitted → left unchanged; '' / null →
 * cleared; anything else → 400 with NO write at all (validated before the phone and
 * main updates); the system role is written exactly as sent (the designation never
 * touches it); user.update / user.create still required (403, 401); create rejects
 * a bad designation before inserting; the directory list returns the field.
 */
process.env.AUTH_TOKEN_SECRET ||= 'users-designation-selfcheck-secret-0123456789abcdef';
process.env.NODE_ENV ||= 'test';

import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';

let failed = 0;
const ok = (cond: boolean, label: string, extra?: unknown) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}${extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ''}`); failed++; }
};

const ROLE_OF: Record<number, string> = { 1: 'UserManager', 2: 'Viewer' };
const PERMS: Record<string, string[]> = { UserManager: ['user.read', 'user.update', 'user.create'], Viewer: ['user.read'] };
let writes: { sql: string; args: any[] }[] = [];
let lastSelect = '';

const prisma = (await import('./config/db.js')).default as any;
prisma.$executeRawUnsafe = async (sql: string, ...args: any[]) => { writes.push({ sql, args }); return 1; };
prisma.$queryRawUnsafe = async (sql: string, ...args: any[]): Promise<any[]> => {
  if (sql.includes('FROM users WHERE id = $1')) {
    const role = ROLE_OF[Number(args[0])];
    return role ? [{ id: Number(args[0]), role, status: 'active', must_change_password: false }] : [];
  }
  if (sql.includes('FROM roles')) return PERMS[String(args[0])] ? [{ permissions: PERMS[String(args[0])] }] : [];
  if (sql.includes('FROM users ORDER BY')) {
    lastSelect = sql;
    return [{ id: 6, name: 'Minhaj', email: 'minhaj@gmail.com', phone: null, role: 'Admin, admin, Developer', status: 'active', project_designation: 'Developer', createdAt: null }];
  }
  throw new Error(`selfcheck: unstubbed query: ${sql.slice(0, 90)}`);
};

const { issueToken } = await import('./utils/authToken.js');
const routes = (await import('./routes/user.routes.js')).default;
const app = express();
app.use(express.json());
app.use('/users', routes);
const server = createServer(app);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/users`;
const send = async (method: string, path: string, body: unknown, userId?: number) => {
  writes = [];
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(userId ? { Authorization: `Bearer ${issueToken(userId)}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const edit = { name: 'Minhaj', email: 'minhaj@gmail.com', roles: ['Admin', 'admin', 'Developer'], status: 'active' };
const designationWrites = () => writes.filter((w) => w.sql.includes('project_designation'));
const roleWrite = () => writes.find((w) => /SET name = \$1, email = \$2, role = \$3/.test(w.sql));

try {
  // ── 1. update ──
  let r = await send('PUT', '/6', { ...edit, project_designation: 'developer' }, 1);
  ok(r.status === 200 && designationWrites().length === 1 && designationWrites()[0].args[0] === 'Developer' && designationWrites()[0].args[1] === 6,
    '1a a listed designation is saved in its canonical spelling ("developer" → "Developer")', writes);
  ok(roleWrite()?.args[2] === 'Admin, admin, Developer', '1b the system role is written exactly as sent: the designation does not touch permissions');
  r = await send('PUT', '/6', edit, 1);
  ok(r.status === 200 && designationWrites().length === 0, '1c designation omitted → left unchanged (no write to it)');
  r = await send('PUT', '/6', { ...edit, project_designation: '' }, 1);
  ok(r.status === 200 && designationWrites().length === 1 && designationWrites()[0].args[0] === null, '1d empty designation → cleared (NULL)');
  r = await send('PUT', '/6', { ...edit, project_designation: null }, 1);
  ok(r.status === 200 && designationWrites()[0]?.args[0] === null, '1e null designation → cleared');
  for (const bad of ['CEO', 'Developer; DROP TABLE users', 42, ['Developer']]) {
    r = await send('PUT', '/6', { ...edit, phone: '+919876543210', project_designation: bad }, 1);
    ok(r.status === 400 && writes.length === 0 && /Developer, Project Manager, Designer, Tester, Other/.test(r.json?.message || ''),
      `1f invalid designation ${JSON.stringify(bad)} → 400 naming the allowed values, and NOTHING written (not even the phone)`, { status: r.status, writes });
  }
  for (const d of ['Project Manager', 'Designer', 'Tester', 'Other']) {
    r = await send('PUT', '/6', { ...edit, project_designation: d }, 1);
    ok(r.status === 200 && designationWrites()[0]?.args[0] === d, `1g "${d}" accepted`);
  }

  // ── 2. permissions unchanged ──
  r = await send('PUT', '/6', { ...edit, project_designation: 'Developer' }, 2);
  ok(r.status === 403 && writes.length === 0, '2a without user.update → 403, nothing written');
  r = await send('PUT', '/6', { ...edit, project_designation: 'Developer' });
  ok(r.status === 401 && writes.length === 0, '2b no token → 401');
  r = await send('POST', '/', { name: 'New Person', email: 'new.person@gmail.com', roles: ['Developer'], project_designation: 'Developer' }, 2);
  ok(r.status === 403 && writes.length === 0, '2c create without user.create → 403');

  // ── 3. create validates before inserting ──
  r = await send('POST', '/', { name: 'New Person', email: 'new.person@gmail.com', roles: ['Developer'], project_designation: 'Boss' }, 1);
  ok(r.status === 400 && writes.length === 0, '3a create with an invalid designation → 400, no insert');

  // ── 4. directory list carries it ──
  const list = await fetch(base, { headers: { Authorization: `Bearer ${issueToken(1)}` } }).then((x) => x.json());
  ok(lastSelect.includes('project_designation') && list[0]?.project_designation === 'Developer', '4a GET /users returns project_designation');
} finally {
  server.close();
}

if (failed) {
  console.error(`\n${failed} project designation check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll project designation checks passed');
