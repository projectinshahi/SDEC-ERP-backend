/**
 * Runnable check: saved-status counting used by the Master Dashboard Projects cards.
 *   npx tsx src/projectStatusCounts.selfcheck.ts
 *
 * Every stored spelling maps to one of the nine statuses (archived wins), the nine
 * buckets sum to the total, and nothing is derived from dates. When the sibling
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

const { projectStatusBucket, countProjectStatuses } = await import('./controllers/project.controller.js');

// [stored status, is_archived, expected bucket]
const CORPUS: Array<[string | null, boolean | null, string]> = [
  ['active', false, 'active'], ['Active', null, 'active'], ['in-progress', false, 'active'], ['In Progress', false, 'active'],
  ['in_progress', false, 'active'], ['ongoing', false, 'active'], ['inprogress', false, 'active'],
  ['on-track', false, 'on-track'], ['On Track', false, 'on-track'], ['ontrack', false, 'on-track'],
  ['delayed', false, 'delayed'], ['overdue', false, 'delayed'],
  ['on-hold', false, 'on-hold'], ['On Hold', false, 'on-hold'], ['paused', false, 'on-hold'], ['hold', false, 'on-hold'],
  ['completed', false, 'completed'], ['done', false, 'completed'], ['closed', false, 'completed'], ['complete', false, 'completed'],
  ['archived', false, 'archived'], ['archive', false, 'archived'],
  ['planning', false, 'planning'], ['planned', false, 'planning'], ['new', false, 'planning'], ['draft', false, 'planning'],
  ['backlog', false, 'planning'], ['todo', false, 'planning'], ['not started', false, 'planning'], ['not_started', false, 'planning'],
  ['at-risk', false, 'at-risk'], ['At Risk', false, 'at-risk'], ['atrisk', false, 'at-risk'], ['risk', false, 'at-risk'],
  ['cancelled', false, 'cancelled'], ['canceled', false, 'cancelled'],
  // archived flag wins over any stored status
  ['active', true, 'archived'], ['on-track', true, 'archived'], ['completed', true, 'archived'], ['cancelled', true, 'archived'],
  // unknown / empty → active (same fallback as everywhere else)
  ['something-else', false, 'active'], ['', false, 'active'], [null, false, 'active'],
];

const bad = CORPUS.filter(([status, is_archived, want]) => projectStatusBucket({ status, is_archived }) !== want);
ok(!bad.length, `bucket mapping for ${CORPUS.length} stored spellings${bad.length ? ` — wrong: ${JSON.stringify(bad)}` : ''}`);

const rows = CORPUS.map(([status, is_archived]) => ({ status, is_archived }));
const c = countProjectStatuses(rows);
const parts = c.active + c.onTrack + c.atRisk + c.delayed + c.onHold + c.planning + c.completed + c.archived + c.cancelled;
ok(c.total === CORPUS.length && parts === c.total, `nine buckets are exclusive and sum to total (${parts} = ${c.total})`);
const want = (b: string) => CORPUS.filter(([, , x]) => x === b).length;
ok(c.active === want('active') && c.onTrack === want('on-track') && c.delayed === want('delayed') && c.onHold === want('on-hold')
  && c.completed === want('completed') && c.archived === want('archived') && c.planning === want('planning')
  && c.atRisk === want('at-risk') && c.cancelled === want('cancelled'), `per-status counts ${JSON.stringify(c)}`);
// Saved status only: a stored "active" project is Active even if its dates are long past.
ok(countProjectStatuses([{ status: 'active', is_archived: false, endDate: '2000-01-01' } as any]).active === 1, 'dates never change the bucket');
ok(countProjectStatuses([]).total === 0, 'empty → zeros');

// Drift guard against the frontend rule (skipped when the frontend checkout isn't beside this repo).
const fe = resolve(dirname(fileURLToPath(import.meta.url)), '../../erp-frontend/lib/projects/projectStatus.ts');
if (existsSync(fe)) {
  const front = await import(pathToFileURL(fe).href);
  const diff = CORPUS.filter(([status, is_archived]) => front.projectTabBucket({ status, is_archived }) !== projectStatusBucket({ status, is_archived }));
  ok(!diff.length, `backend bucket == frontend projectTabBucket for all ${CORPUS.length} spellings${diff.length ? ` — differs: ${JSON.stringify(diff)}` : ''}`);
  const f = front.countProjectStatuses(rows);
  ok(f.all === c.total && f.active === c.active && f['on-track'] === c.onTrack && f.delayed === c.delayed && f['on-hold'] === c.onHold
    && f.completed === c.completed && f.archived === c.archived && f.planning === c.planning && f['at-risk'] === c.atRisk
    && f.cancelled === c.cancelled, 'backend counts == frontend countProjectStatuses');
} else {
  console.log('- frontend checkout not found next to this repo; cross-repo drift check skipped');
}

if (failed) {
  console.error(`\n${failed} project status count check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll project status count checks passed');
