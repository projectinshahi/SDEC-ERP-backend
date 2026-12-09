import { Prisma } from '@prisma/client';
import { permissionGranted } from './salesPermissions.js';

/**
 * Dashboard "Recent Activity" — which existing permission a user needs to see one
 * activity_logs row. A user without a module's permission must see nothing from
 * that module, even about records they acted on or were assigned to.
 *
 * Rows are classified by the entity they reference first (the most reliable
 * signal), then by the `type` prefix its writer uses, then by project. Every key
 * below is the gate on that module's own read API, so the feed can never be wider
 * than what the user could fetch directly:
 *   lead / deal ............ sales.leads.view / sales.deals.view
 *   ticket ................. tickets.read, or sales.tickets.view for sales tickets
 *   blocker_* .............. blockers.read
 *   bug_* .................. bugs.read
 *   task / board / sprint .. task.read
 *   marketing_* ............ the marketing route keys (content/assets/campaigns/costs/attendance)
 *   meeting* ............... meetings.read
 *   user admin ............. user.read
 *   sales teams/targets/reports/tasks/incentives ... their sales.* keys
 *   anything else on a project ... project.view
 * A row that matches nothing is hidden from non-admins (deny by default).
 *
 * The classification runs IN THE DATABASE, so the feed's LIMIT applies to rows the
 * user may see — not to a window of rows filtered afterwards.
 */

const PERSONAL = 'personal';

/**
 * [SQL condition, requirement]. FIRST MATCH WINS: the order is the priority. A
 * requirement is the permission keys that grant the row (ANY, `|`-separated) or
 * 'personal' (the user's own account events, always visible). Conditions are fixed
 * SQL over `a` (activity_logs) and `t` (its ticket, LEFT JOINed); starts_with and ~
 * match exactly ('_' is a literal here, unlike in LIKE).
 */
const RULES: ReadonlyArray<readonly [string, string]> = [
  ['a.lead_id IS NOT NULL', 'sales.leads.view'],
  ['a.deal_id IS NOT NULL', 'sales.deals.view'],
  ["a.ticket_id IS NOT NULL AND t.module = 'sales'", 'sales.tickets.view'],
  ['a.ticket_id IS NOT NULL', 'tickets.read'],
  ["a.blocker_id IS NOT NULL OR starts_with(a.type, 'blocker_')", 'blockers.read'],
  ["starts_with(a.type, 'bug_')", 'bugs.read'],
  ['a.task_id IS NOT NULL', 'task.read'],
  // Generic attachment rows left here come from exactly two writers:
  // blocker attachments stamp the project, bug attachments stamp nothing.
  ["starts_with(a.type, 'attachment_') AND a.project_id IS NOT NULL", 'blockers.read'],
  ["starts_with(a.type, 'attachment_')", 'bugs.read'],
  ["starts_with(a.type, 'marketing_asset_')", 'marketing.assets.view'],
  ["starts_with(a.type, 'marketing_campaign_') OR starts_with(a.type, 'marketing_influencer_')", 'marketing.campaigns.view|marketing.financials.view'],
  ["starts_with(a.type, 'marketing_expense_') OR a.type = 'marketing_finance_settings_updated'", 'marketing.costs.view|marketing.financials.view'],
  ["starts_with(a.type, 'marketing_attendance_')", 'marketing.attendance.view'],
  ["starts_with(a.type, 'marketing_')", 'marketing.content.view'],
  ["starts_with(a.type, 'meeting')", 'meetings.read'],
  ["a.type ~ '^(task|board|column|sprint)_'", 'task.read'],
  ["a.type IN ('user_created', 'user_deleted', 'temp_password_generated', 'welcome_email_sent')", 'user.read'],
  ["starts_with(a.type, 'team_')", 'sales.teams.view'],
  ["starts_with(a.type, 'target_')", 'sales.targets.view'],
  ["starts_with(a.type, 'report_')", 'sales.reports.view'],
  ["starts_with(a.type, 'sales_task_')", 'sales.tasks.view'],
  ["starts_with(a.type, 'incentive_slab_')", 'sales.incentive.manage'],
  ['a.project_id IS NOT NULL', 'project.view'],
  ["a.type IN ('password_changed', 'user_updated')", PERSONAL],
];

/** SQL expression: a row's requirement, or NULL when unclassified (→ hidden). Static text only. */
export const ACTIVITY_REQUIREMENT_SQL = Prisma.raw(
  `(CASE ${RULES.map(([cond, need]) => `WHEN ${cond} THEN '${need}'`).join(' ')} ELSE NULL END)`,
);

/** Requirements a NON-admin holding `permissions` satisfies (global admins bypass upstream). */
export function visibleActivityRequirements(permissions: string[]): string[] {
  return [...new Set(RULES.map(([, need]) => need))].filter(
    (need) => need === PERSONAL || need.split('|').some((key) => permissionGranted(permissions, key)),
  );
}
