/**
 * Self-check for the dashboard activity-feed filter. Evaluates the real SQL
 * classifier in Postgres over literal VALUES rows (reads no table, writes nothing).
 * Run (dev DB): npx tsx src/utils/activityAccess.selfcheck.ts
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import prisma from '../config/db.js';
import { ACTIVITY_REQUIREMENT_SQL, visibleActivityRequirements as visible } from './activityAccess.js';

type Row = {
  type: string; project_id?: string; task_id?: string; lead_id?: number; deal_id?: number;
  ticket_id?: number; blocker_id?: number; module?: string;
};
const CASES: Array<[Row, string | null]> = [
  // Entity references win over the type.
  [{ type: 'status_change', lead_id: 1, project_id: 'p' }, 'sales.leads.view'],
  [{ type: 'deal_updated', deal_id: 2 }, 'sales.deals.view'],
  [{ type: 'ticket_created', ticket_id: 3, module: 'sales' }, 'sales.tickets.view'],
  [{ type: 'ticket_created', ticket_id: 3, module: 'development' }, 'tickets.read'],
  [{ type: 'ticket_created', ticket_id: 3 }, 'tickets.read'], // ticket row gone → dev key
  [{ type: 'attachment_uploaded', task_id: 't1' }, 'task.read'],
  // Type prefixes for writers that only stamp a project (or nothing).
  [{ type: 'bug_created', project_id: 'p' }, 'bugs.read'],
  [{ type: 'blocker_comment_added', project_id: 'p' }, 'blockers.read'],
  [{ type: 'attachment_uploaded', project_id: 'p' }, 'blockers.read'],
  [{ type: 'attachment_uploaded' }, 'bugs.read'],
  [{ type: 'sprint_created', project_id: 'p' }, 'task.read'],
  [{ type: 'marketing_content_created', project_id: 'p' }, 'marketing.content.view'],
  [{ type: 'marketing_expense_submitted' }, 'marketing.costs.view|marketing.financials.view'],
  [{ type: 'meeting_scheduled' }, 'meetings.read'],
  [{ type: 'user_created' }, 'user.read'],
  [{ type: 'project_status_changed', project_id: 'p' }, 'project.view'],
  [{ type: 'password_changed' }, 'personal'],
  // Unclassified → NULL → hidden. '_' is literal (a LIKE would match 'bugX…' / 'tasks_…').
  [{ type: 'status_change' }, null],
  [{ type: 'bugXcreated' }, null],
  [{ type: 'tasks_imported' }, null],
];

const rows = await prisma.$queryRaw<{ n: number; need: string | null }[]>`
  SELECT a.n, ${ACTIVITY_REQUIREMENT_SQL} AS need
  FROM (VALUES ${Prisma.join(CASES.map(([r], n) => Prisma.sql`(${n}::int, ${r.type}::varchar,
    ${r.project_id ?? null}::varchar, ${r.task_id ?? null}::varchar, ${r.lead_id ?? null}::int,
    ${r.deal_id ?? null}::int, ${r.ticket_id ?? null}::int, ${r.blocker_id ?? null}::int, ${r.module ?? null}::varchar)`))})
    AS a(n, type, project_id, task_id, lead_id, deal_id, ticket_id, blocker_id, module)
  CROSS JOIN LATERAL (SELECT a.module AS module) t
  ORDER BY a.n`;
await prisma.$disconnect();
rows.forEach(({ n, need }) => assert.equal(need, CASES[n][1], `case ${n}: ${JSON.stringify(CASES[n][0])}`));
assert.equal(rows.length, CASES.length);

// Grants go through the existing coarse→granular bridges; 'personal' is always visible.
assert.deepEqual(visible([]), ['personal']);
assert.ok(visible(['project.view']).includes('project.view'));
assert.ok(!visible(['project.view']).includes('task.read'));
assert.ok(!visible(['hr.attendance.view']).includes('project.view'));
assert.ok(visible(['sales.view']).includes('sales.leads.view')); // sales.view ⇒ sales.*.view
assert.ok(!visible(['task.read']).includes('bugs.read'));
assert.ok(visible(['marketing.financials.view']).includes('marketing.costs.view|marketing.financials.view'));
// Sales-only / Marketing-only users: their module's rows, nobody else's.
const sales = visible(['sales.view']);
for (const key of ['sales.leads.view', 'sales.deals.view', 'sales.tickets.view', 'sales.tasks.view', 'personal']) assert.ok(sales.includes(key), key);
for (const key of ['project.view', 'task.read', 'tickets.read', 'marketing.content.view', 'user.read']) assert.ok(!sales.includes(key), key);
const marketing = visible(['marketing.content.view', 'marketing.campaigns.view']);
for (const key of ['marketing.content.view', 'marketing.campaigns.view|marketing.financials.view', 'personal']) assert.ok(marketing.includes(key), key);
for (const key of ['sales.leads.view', 'project.view', 'marketing.costs.view|marketing.financials.view']) assert.ok(!marketing.includes(key), key);

console.log('activityAccess selfcheck: OK');
