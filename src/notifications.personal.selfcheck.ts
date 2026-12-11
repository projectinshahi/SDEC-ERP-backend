/**
 * Runnable regression check: notifications are PERSONAL.
 *   npx tsx src/notifications.personal.selfcheck.ts   (npm run test:notifications)
 *
 * Drives the REAL /notifications and /projects routers over HTTP (real
 * authenticate middleware, signed tokens) and calls the REAL event handlers
 * (project, Kanban task, leave, stalled deal, reminders, mentions). Prisma is
 * replaced by an in-memory store — nothing touches a database.
 *
 * Fixture users (synthetic):
 *   1 Asha Admin (Super Admin)   2 Ben Owner (BDE, team of 8)   3 Cara Other (BDE, no team)
 *   4 Priya Lead (Project Manager — the old "role contains manager" leak target)
 *   5 Ravi Kumar (Developer)     6 Ravi Shah (Developer)        7 Zed Gone (INACTIVE)
 *   8 Tina Team (Sales Manager, manages Ben's team)
 */
process.env.AUTH_TOKEN_SECRET ||= 'notifications-selfcheck-secret-0123456789abcdef';
process.env.NODE_ENV ||= 'test';

import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

let failed = 0;
const ok = (cond: boolean, label: string) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}`); failed++; }
};

// ── In-memory DB ─────────────────────────────────────────────────────────────
const USERS = [
  { id: 1, name: 'Asha Admin', role: 'Super Admin', status: 'active' },
  { id: 2, name: 'Ben Owner', role: 'BDE', status: 'active' },
  { id: 3, name: 'Cara Other', role: 'BDE', status: 'active' },
  { id: 4, name: 'Priya Lead', role: 'Project Manager', status: 'active' },
  { id: 5, name: 'Ravi Kumar', role: 'Developer', status: 'active' },
  { id: 6, name: 'Ravi Shah', role: 'Developer', status: 'active' },
  { id: 7, name: 'Zed Gone', role: 'Developer', status: 'inactive' },
  { id: 8, name: 'Tina Team', role: 'Sales Manager', status: 'active' },
];
const ROLES = [
  { name: 'Sales Manager', permissions: ['sales.view', 'sales.approve'] },
  { name: 'Super Admin', permissions: [] },
  { name: 'Project Manager', permissions: ['project.read'] },
];
let notifs: any[] = [];
let seq = 0;
const reset = () => { notifs = []; };
const inbox = (uid: number) => notifs.filter((n) => n.user_id === uid);
const recipients = () => [...new Set(notifs.map((n) => n.user_id))].sort((a, b) => a - b);

const matches = (row: any, where: any = {}) => Object.entries(where).every(([k, v]: [string, any]) =>
  v && typeof v === 'object' && 'in' in v ? v.in.includes(row[k]) : row[k] === v);

const prisma = (await import('./config/db.js')).default as any;
const stub = (name: string, value: any) => Object.defineProperty(prisma, name, { value, configurable: true, writable: true });

stub('notifications', {
  create: async ({ data }: any) => { const n = { id: ++seq, created_at: new Date(Date.UTC(2026, 0, 1) + seq * 1000), ...data }; notifs.push(n); return n; },
  findMany: async ({ where, skip = 0, take = 20 }: any) =>
    notifs.filter((n) => matches(n, where)).sort((a, b) => b.created_at - a.created_at).slice(skip, skip + take),
  count: async ({ where }: any) => notifs.filter((n) => matches(n, where)).length,
  findFirst: async ({ where }: any) => notifs.find((n) => matches(n, where)) ?? null,
  updateMany: async ({ where, data }: any) => { const hit = notifs.filter((n) => matches(n, where)); hit.forEach((n) => Object.assign(n, data)); return { count: hit.length }; },
});
stub('users', {
  findMany: async ({ where }: any = {}) => USERS.filter((u) => {
    if (!where) return true;
    if (where.id?.in) return where.id.in.includes(u.id);
    if (where.name?.equals) return u.name.toLowerCase() === String(where.name.equals).toLowerCase();
    if (where.status) return u.status === where.status;
    return true;
  }),
  findUnique: async ({ where }: any) => USERS.find((u) => u.id === Number(where.id)) ?? null,
});
stub('activity_logs', { create: async () => ({}) });

// Project p1: members Ben (2, admin) + Ravi Kumar (5). Cara (3) is NOT a member.
let members = [{ id: 11, project_id: 'p1', user_id: 2, role: 'admin', capacity_points: 0 }, { id: 12, project_id: 'p1', user_id: 5, role: 'editor', capacity_points: 0 }];
const project = () => ({
  id: 'p1', name: 'ERP Revamp', status: 'active', category: null, owner_id: 2, is_archived: false, createdAt: new Date(), updatedAt: new Date(),
  owner: USERS[1], project_members: members.map((m) => ({ ...m, user: USERS.find((u) => u.id === m.user_id) })),
});
stub('projects', {
  findUnique: async () => project(),
  updateMany: async () => ({ count: 1 }),
  findUniqueOrThrow: async () => project(),
});
stub('project_members', {
  findUnique: async () => null,
  findMany: async ({ where }: any) => members.filter((m) => m.project_id === where.project_id),
  create: async ({ data }: any) => { const m = { id: 99, capacity_points: 0, ...data }; members.push(m); return m; },
});
stub('$transaction', async (fn: any) => fn(prisma));

// Kanban: one task store.
const tasks = new Map<string, any>();
stub('kanban_tasks', {
  aggregate: async () => ({ _max: { order_index: 0 } }),
  findFirst: async ({ where }: any) => tasks.get(where.id) ?? null,
  findUnique: async ({ where }: any) => (tasks.has(where.id) ? { ...tasks.get(where.id), board: null } : null),
  create: async ({ data }: any) => { tasks.set(data.id, { ...data }); return { ...data, board: null }; },
  update: async ({ where, data }: any) => { const t = { ...tasks.get(where.id), ...data }; tasks.set(where.id, t); return { ...t, board: null }; },
});
stub('kanban_columns', { findUnique: async ({ where }: any) => ({ id: where.id, label: where.id === 'col-done' ? 'Done' : 'In Progress' }) });

// Sales team: Ben (2) is in Tina's (8) team; Cara (3) is in no team.
stub('salesTeamMember', { findUnique: async ({ where }: any) => (where.userId === 2 ? { team: { managerId: 8, archived: false } } : null) });

// Raw SQL used by auth middleware, permissionHolderIds and the leave handlers.
prisma.$queryRawUnsafe = async (sql: string, ...args: any[]): Promise<any[]> => {
  if (sql.includes('FROM leaves l JOIN employees')) return [{ user_id: 2, from_d: '2026-12-20', to_d: '2026-12-22' }];
  if (sql.includes('SELECT id, employee_id, start_date, end_date FROM leaves')) return [{ id: 50, employee_id: 900, start_date: '2026-12-20', end_date: '2026-12-22' }];
  if (sql.includes('FROM leaves')) return []; // no overlapping approved leave
  if (sql === 'SELECT name, permissions FROM roles;') return ROLES;
  if (sql.includes('FROM users')) {
    const u = USERS.find((x) => x.id === Number(args[0]));
    return u ? [{ id: u.id, role: u.role, status: u.status, must_change_password: false }] : [];
  }
  if (sql.includes('FROM roles')) return [{ permissions: ['project.read'] }];
  throw new Error(`selfcheck: unstubbed query: ${sql.slice(0, 80)}`);
};
prisma.$executeRawUnsafe = async () => 1;

// ── Handlers under test ──────────────────────────────────────────────────────
const { notificationService } = await import('./services/notification.service.js');
const { activityService } = await import('./services/activity.service.js');
const { stalledDealService } = await import('./services/stalledDeal.service.js');
const { leadReminderService } = await import('./services/leadReminder.service.js');
const kanban = await import('./controllers/kanban.controller.js');
const projectCtl = await import('./controllers/project.controller.js');
const leave = await import('./controllers/hr/leave.controller.js');
const { issueToken } = await import('./utils/authToken.js');

/** Call an express handler directly with a minimal req/res. */
const call = async (handler: any, { userId, params = {}, body = {}, userRole = 'Developer' }: any) => {
  let status = 200;
  const res: any = { status(c: number) { status = c; return res; }, json() { return res; } };
  await handler({ userId, params, body, query: {}, userRole, headers: {} }, res);
  return status;
};

const app = express();
app.use(express.json());
app.use('/notifications', (await import('./routes/notification.routes.js')).default);
app.use('/projects', (await import('./routes/project.routes.js')).default);
const server = createServer(app);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const http = async (userId: number, method: string, path: string) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${issueToken(userId)}` } });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
};

try {
  // ── Recipient pipeline ─────────────────────────────────────────────────────
  reset();
  await notificationService.createNotifications([2, 2, 2, 3, 3], { type: 'x', title: 't', message: 'm', entityType: 'lead', entityId: 1 });
  ok(notifs.length === 2 && recipients().join() === '2,3', '8. duplicate recipients for one event collapse to one row each');
  reset();
  await notificationService.createNotifications([2, 3], { actorId: 2, type: 'x', title: 't', message: 'm', entityType: 'lead', entityId: 1 });
  ok(recipients().join() === '3', '7. actor is never notified about their own action (batch)');
  reset();
  await notificationService.createNotification({ userId: 7, type: 'x', title: 't', message: 'm', entityType: 'lead', entityId: 1 });
  ok(notifs.length === 0, 'deactivated users receive nothing');

  // ── 1/2/3: assignment reaches the assignee only ────────────────────────────
  reset();
  await call(kanban.createTask, { userId: 3, body: { title: 'Build login', status: 'col-todo', assignee: 'Ravi Kumar' } });
  const taskId = [...tasks.keys()][0];
  ok(recipients().join() === '5' && inbox(5)[0].title === 'Task assigned to you', '1. User A (Ravi Kumar) is notified of the task assigned to them');
  ok(inbox(2).length === 0 && inbox(3).length === 0, '2. User B / the actor do not receive User A\'s notification');
  ok(inbox(1).length === 0 && inbox(4).length === 0, '3. Admin and "manager"-role users are NOT automatically recipients');
  ok(inbox(5)[0].entity_type === 'task' && inbox(5)[0].entity_key === taskId, 'string task id kept in entity_key for click routing');

  reset();
  await call(kanban.createTask, { userId: 3, body: { title: 'Ambiguous', status: 'col-todo', assignee: 'Ravi' } });
  ok(notifs.length === 0, 'name-string assignee resolves only on an EXACT unique match ("Ravi" → nobody)');

  // ── 6: reassignment moves future notifications to the new assignee ─────────
  reset();
  await call(kanban.updateTask, { userId: 3, params: { id: taskId }, body: { assignee: 'Ben Owner' } });
  ok(recipients().join() === '2' && inbox(2)[0].type === 'reassignment', '6a. reassignment notifies the NEW assignee only');
  reset();
  await call(kanban.updateTask, { userId: 3, params: { id: taskId }, body: { status: 'col-done', dueDate: '2026-12-31' } });
  await call(kanban.moveTask, { userId: 3, body: { taskId, targetStatus: 'col-todo' } });
  ok(recipients().join() === '2' && inbox(5).length === 0, '6b. later status/due-date changes reach the new assignee, not the old one');
  reset();
  await call(kanban.updateTask, { userId: 2, params: { id: taskId }, body: { status: 'col-done' } });
  ok(notifs.length === 0, '7. assignee changing their own task gets no self-notification');

  // ── 4/5: project members vs unrelated users ────────────────────────────────
  reset();
  await call(projectCtl.updateProjectStatus, { userId: 2, params: { id: 'p1' }, body: { status: 'On Hold' } });
  ok(recipients().join() === '5' && inbox(5)[0].type === 'status_change', '4. project members receive the project status change (actor excluded)');
  ok(inbox(3).length === 0 && inbox(1).length === 0 && inbox(4).length === 0, '5. non-members (incl. admin / manager roles) receive nothing');
  ok(inbox(5)[0].entity_key === 'p1', 'project string id kept in entity_key (was stored as 0)');
  reset();
  await call(projectCtl.addProjectMember, { userId: 2, params: { id: 'p1' }, body: { userId: 6, role: 'viewer' } });
  ok(recipients().join() === '6' && inbox(6)[0].title === 'Added to project', '4b. an added project member is notified; existing members are not spammed');

  // ── Sales: stalled deal → owner + TEAM manager, never org-wide ─────────────
  stub('dealStage', { findMany: async () => [{ name: 'Proposal', stalledThresholdDays: 1 }] });
  stub('deal', {
    findMany: async () => [
      { id: 91, title: 'Teamed deal', stage: 'Proposal', status: 'open', ownerId: 2, lastStageChangeAt: new Date(Date.now() - 9e8), createdAt: new Date(), stalled: false, stalledNotifiedAt: null },
      { id: 92, title: 'Solo deal', stage: 'Proposal', status: 'open', ownerId: 3, lastStageChangeAt: new Date(Date.now() - 9e8), createdAt: new Date(), stalled: false, stalledNotifiedAt: null },
    ],
    update: async () => ({}),
  });
  reset();
  await stalledDealService.scanStalledDeals();
  ok(notifs.filter((n) => n.entity_id === 91).map((n) => n.user_id).sort().join() === '2,8', 'stalled deal → owner + their team manager');
  ok(notifs.filter((n) => n.entity_id === 92).map((n) => n.user_id).join() === '3', 'un-teamed owner → owner only (no "every admin/manager" fallback)');
  ok(inbox(1).length === 0 && inbox(4).length === 0, '3. admin / Project Manager no longer receive Sales deal alerts');

  // ── 8: reminder sweep cannot double-send ───────────────────────────────────
  let claimed = false;
  stub('followUp', {
    findMany: async () => [{ id: 70, ownerId: 2, leadId: 5, title: 'Call back', scheduledDate: new Date(), lead: { id: 5, title: 'Acme' } }],
    updateMany: async () => { const first = !claimed; claimed = true; return { count: first ? 1 : 0 }; },
  });
  reset();
  await Promise.all([leadReminderService.scanDueReminders(), leadReminderService.scanDueReminders()]);
  ok(notifs.length === 1 && notifs[0].user_id === 2, '8. overlapping reminder sweeps send the due reminder exactly once');

  // ── Mentions: exact only ───────────────────────────────────────────────────
  reset();
  await activityService.extractAndLogMentions('ping @ravi @Ravi_Kumar @asha @zed @an @cara', 3, undefined, undefined, 'Bug #12 Discussion');
  ok(recipients().join() === '1,5', '@mention: full name + unique first name only (ambiguous "@ravi", partial "@an", inactive "@zed", self "@cara" → nobody)');
  ok(notifs.every((n) => n.entity_type === 'bug' && n.entity_id === 12), '@mention links to the bug it was made in');

  // ── HR: leave decision → the employee only ─────────────────────────────────
  reset();
  await call(leave.approveLeave, { userId: 1, userRole: 'Super Admin', params: { id: '50' } });
  ok(recipients().join() === '2' && inbox(2)[0].entity_type === 'leave', 'HR: leave decision reaches only the requesting employee');

  // ── 9–12: REST isolation ───────────────────────────────────────────────────
  reset();
  for (const uid of [2, 2, 2, 3, 1]) await notificationService.createNotification({ userId: uid, type: 'assignment', title: `for ${uid}`, message: 'm', entityType: 'lead', entityId: 1 });
  const benIds = inbox(2).map((n) => n.id);
  const caraId = inbox(3)[0].id;

  const ben = await http(2, 'GET', '/notifications');
  ok(ben.status === 200 && ben.json.notifications.length === 3 && ben.json.notifications.every((n: any) => n.user_id === 2), '2. GET /notifications returns only the caller\'s rows');
  ok(ben.json.notifications[0].id === Math.max(...benIds), 'newest first');
  ok(ben.json.unreadCount === 3 && (await http(3, 'GET', '/notifications')).json.unreadCount === 1, '11. unread count is per user');
  const admin = await http(1, 'GET', '/notifications');
  ok(admin.json.notifications.length === 1 && admin.json.unreadCount === 1, '3. admin sees only their own notifications (no bypass)');

  ok((await http(2, 'PATCH', `/notifications/${caraId}/read`)).status === 404 && inbox(3)[0].is_read === false, '12. marking another user\'s notification is rejected (404) and changes nothing');
  ok((await http(1, 'PATCH', `/notifications/${caraId}/read`)).status === 404, '12. admin cannot mark another user\'s notification either');
  ok((await http(2, 'PATCH', `/notifications/${benIds[0]}/read`)).status === 200 && inbox(2).filter((n) => n.is_read).length === 1 && inbox(3)[0].is_read === false,
    '9. read state is per recipient');
  ok((await http(2, 'PATCH', '/notifications/read-all')).status === 200 && inbox(2).every((n) => n.is_read) && !inbox(3)[0].is_read && !inbox(1)[0].is_read,
    '10. mark-all-read only touches the caller\'s rows');
  const page = await http(2, 'GET', '/notifications?limit=100000&page=abc');
  ok(page.status === 200 && page.json.pagination.limit === 100 && page.json.pagination.page === 1, 'bad paging is clamped (no 500, no unbounded read)');
  ok((await http(2, 'GET', '/notifications?userId=3')).json.notifications.every((n: any) => n.user_id === 2), 'a client-supplied userId is ignored');

  // ── 13/14: target details stay permission-checked ──────────────────────────
  ok((await http(3, 'GET', '/projects/p1')).status === 403, '13. a user unrelated to the project cannot open its details (existing check intact)');
  ok((await http(5, 'GET', '/projects/p1')).status === 200, '14. a member still can (existing module permissions unchanged)');

  // ── 15: no notifier picks recipients by role name ──────────────────────────
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; });
  const notifiers = walk('src').filter((f) => !f.includes('selfcheck') && /notificationService\.|notifyProjectUsers|notifyTaskAssignee/.test(readFileSync(f, 'utf8')));
  const offenders = notifiers.filter((f) => /role:\s*\{\s*contains:\s*'(manager|sales)'/i.test(readFileSync(f, 'utf8')) || /getGlobalManagerIds|getManagerIds\(/.test(readFileSync(f, 'utf8')));
  ok(notifiers.length > 20 && offenders.length === 0, `15. no notifying module selects recipients by role name (${notifiers.length} files scanned)`);
  ok(!/notifications\.create\(/.test(walk('src').filter((f) => !f.endsWith('notification.service.ts') && !f.includes('selfcheck')).map((f) => readFileSync(f, 'utf8')).join('\n')),
    '15. every notification is written through the shared recipient pipeline');
} finally {
  server.close();
}

if (failed) {
  console.error(`\n${failed} personal-notification check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll personal-notification checks passed.');
process.exit(0);
