/**
 * Runnable check: saved-status counting used by the Master Dashboard Projects cards.
 *   npx tsx src/projectStatusCounts.selfcheck.ts
 *
 * Every stored spelling maps to one of the eight statuses, the eight buckets sum to
 * the total, the archive FLAG never changes the bucket (Archived is not a status
 * since Dec 2026), retired values (On Track, Archived) read as Active but can never
 * be saved, and nothing is derived from dates. The retired-status mapping rule
 * (src/scripts/migrateRetiredProjectStatuses.ts) is checked too. When the sibling
 * erp-frontend checkout is present, the backend rule is also compared value-for-value
 * with the frontend's projectTabBucket / countProjectStatuses (Development Projects
 * tabs + Projects Overview PDF) so the three views cannot drift apart.
 */
process.env.NODE_ENV ||= 'test';

import { existsSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { resolve, dirname } from 'path';

let failed = 0;
const ok = (cond: boolean, label: string) => {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}`); failed++; }
};

const { normalizeProjectStatus, countProjectStatuses, projectStatusError } = await import('./utils/projectStatus.js');
const { mapRetiredStatus } = await import('./scripts/migrateRetiredProjectStatuses.js');

const STATUSES = ['active', 'delayed', 'on-hold', 'uat', 'completed', 'planning', 'at-risk', 'cancelled'];
// [stored status, is_archived, expected bucket]
const CORPUS: Array<[string | null, boolean | null, string]> = [
  ['active', false, 'active'], ['Active', null, 'active'], ['in-progress', false, 'active'], ['In Progress', false, 'active'],
  ['in_progress', false, 'active'], ['ongoing', false, 'active'], ['inprogress', false, 'active'],
  ['delayed', false, 'delayed'], ['overdue', false, 'delayed'],
  ['on-hold', false, 'on-hold'], ['On Hold', false, 'on-hold'], ['paused', false, 'on-hold'], ['hold', false, 'on-hold'],
  ['uat', false, 'uat'], ['UAT', false, 'uat'], ['user acceptance testing', false, 'uat'], ['in-uat', false, 'uat'],
  ['completed', false, 'completed'], ['done', false, 'completed'], ['closed', false, 'completed'], ['complete', false, 'completed'],
  ['planning', false, 'planning'], ['planned', false, 'planning'], ['new', false, 'planning'], ['draft', false, 'planning'],
  ['backlog', false, 'planning'], ['todo', false, 'planning'], ['not started', false, 'planning'], ['not_started', false, 'planning'],
  ['at-risk', false, 'at-risk'], ['At Risk', false, 'at-risk'], ['atrisk', false, 'at-risk'], ['risk', false, 'at-risk'],
  ['cancelled', false, 'cancelled'], ['canceled', false, 'cancelled'],
  // the archive flag never changes the bucket: an archived project counts under its real status
  ['active', true, 'active'], ['completed', true, 'completed'], ['cancelled', true, 'cancelled'], ['uat', true, 'uat'],
  // retired values not yet mapped read as Active (never a crash, never a ghost bucket)
  ['on-track', false, 'active'], ['On Track', false, 'active'], ['ontrack', false, 'active'],
  ['archived', true, 'active'], ['archive', false, 'active'],
  // unknown / empty → active (same fallback as everywhere else)
  ['something-else', false, 'active'], ['', false, 'active'], [null, false, 'active'],
];

const bad = CORPUS.filter(([status, , want]) => normalizeProjectStatus(status) !== want);
ok(!bad.length, `bucket mapping for ${CORPUS.length} stored spellings${bad.length ? ` — wrong: ${JSON.stringify(bad)}` : ''}`);

const rows = CORPUS.map(([status, is_archived]) => ({ status, is_archived }));
const c = countProjectStatuses(rows);
const parts = c.active + c.delayed + c.onHold + c.uat + c.completed + c.planning + c.atRisk + c.cancelled;
ok(c.total === CORPUS.length && parts === c.total, `eight buckets are exclusive and sum to total (${parts} = ${c.total})`);
const want = (b: string) => CORPUS.filter(([, , x]) => x === b).length;
ok(c.active === want('active') && c.delayed === want('delayed') && c.onHold === want('on-hold') && c.uat === want('uat')
  && c.completed === want('completed') && c.planning === want('planning') && c.atRisk === want('at-risk')
  && c.cancelled === want('cancelled'), `per-status counts ${JSON.stringify(c)}`);
ok(c.archived === CORPUS.filter(([, a]) => a === true).length, `archived = archive-flag count (${c.archived}), not a bucket`);
ok(!('onTrack' in c), 'no On Track bucket');
// Saved status only: a stored "active" project is Active even if its dates are long past.
ok(countProjectStatuses([{ status: 'active', is_archived: false, endDate: '2000-01-01' } as any]).active === 1, 'dates never change the bucket');
ok(countProjectStatuses([]).total === 0, 'empty → zeros');

// Writes: every live status and synonym is accepted; retired and unknown values are not.
ok(STATUSES.every((s) => projectStatusError(s) === null) && projectStatusError('User Acceptance Testing') === null, 'all eight statuses (and synonyms) may be saved');
for (const retired of ['on-track', 'On Track', 'ontrack', 'archived', 'Archived', 'archive']) {
  ok(/no longer a project status/.test(projectStatusError(retired) || ''), `"${retired}" is rejected as retired`);
}
ok(projectStatusError('bogus') !== null && projectStatusError('') !== null && projectStatusError(5) !== null, 'unknown / empty / non-string rejected');

// Retired-status mapping (the one-off script's rule).
const M: Array<[string, string | null, string | null]> = [
  ['on-track', null, 'active'], ['On Track', 'delayed', 'active'],
  ['archived', 'on-hold', 'on-hold'], ['archived', 'Completed', 'completed'], ['archived', 'done', 'completed'],
  ['archived', null, 'active'], ['archived', 'archived', 'active'], ['archived', 'on-track', 'active'], ['archived', 'garbage', 'active'],
  ['active', null, null], ['uat', 'archived', null], ['completed', null, null],
];
const mBad = M.filter(([status, before, to]) => mapRetiredStatus({ status, status_before_archive: before }) !== to);
ok(!mBad.length, `retired-status mapping for ${M.length} cases${mBad.length ? ` — wrong: ${JSON.stringify(mBad)}` : ''}`);

// Drift guard against the frontend rule (skipped when the frontend checkout isn't beside this repo).
const fe = resolve(dirname(fileURLToPath(import.meta.url)), '../../erp-frontend/lib/projects/projectStatus.ts');
if (existsSync(fe)) {
  const front = await import(pathToFileURL(fe).href);
  const diff = CORPUS.filter(([status, is_archived]) => front.projectTabBucket({ status, is_archived }) !== normalizeProjectStatus(status));
  ok(!diff.length, `backend bucket == frontend projectTabBucket for all ${CORPUS.length} spellings${diff.length ? ` — differs: ${JSON.stringify(diff)}` : ''}`);
  ok(JSON.stringify(front.PROJECT_STATUSES.map((s: { value: string }) => s.value)) === JSON.stringify(STATUSES), 'frontend offers exactly the eight statuses, UAT between On Hold and Completed');
  const f = front.countProjectStatuses(rows);
  ok(f.all === c.total && f.active === c.active && f.delayed === c.delayed && f['on-hold'] === c.onHold && f.uat === c.uat
    && f.completed === c.completed && f.planning === c.planning && f['at-risk'] === c.atRisk
    && f.cancelled === c.cancelled, 'backend counts == frontend countProjectStatuses');
} else {
  console.log('- frontend checkout not found next to this repo; cross-repo drift check skipped');
}

if (failed) {
  console.error(`\n${failed} project status count check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll project status count checks passed');
