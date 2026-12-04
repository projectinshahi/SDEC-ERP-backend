/**
 * One-off mapping of the project statuses retired in Dec 2026:
 *   On Track → Active
 *   Archived → the pre-archive status (status_before_archive), or Active when that
 *              is missing or not a live status.
 * The archive FLAG (is_archived) and status_before_archive are left as they are,
 * updatedAt is not touched, and no row is deleted.
 *
 * Dry run (the default; read-only). Lists exactly the rows that would change, writes
 * a JSON backup of them, then re-reads the file to verify it:
 *   npx tsx src/scripts/migrateRetiredProjectStatuses.ts --db=dev --out=<dir>
 * Apply. Changes EXACTLY the rows in that backup, in one transaction. Aborts with no
 * change if the live rows no longer match the backup:
 *   npx tsx src/scripts/migrateRetiredProjectStatuses.ts --db=dev --apply --backup=<file>
 * Revert. Puts the backed-up statuses back, only on rows still at the mapped value:
 *   npx tsx src/scripts/migrateRetiredProjectStatuses.ts --db=dev --revert --backup=<file>
 *
 * --db is required and picks DATABASE_URL_DEV or DATABASE_URL_PROD explicitly.
 * NODE_ENV is never read, so the target can't be chosen by accident.
 */
import 'dotenv/config';
import pg from 'pg';
import { createHash } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { normalizeProjectStatus, projectStatusError, statusKey } from '../utils/projectStatus.js';

export interface ProjectRow { id: string; name: string; status: string; is_archived: boolean | null; status_before_archive: string | null }
export interface StatusChange extends ProjectRow { to: string }
interface Backup { db: string; createdAt: string; sha256: string; changes: StatusChange[] }

/** The status a retired value maps to, or null when the row needs no change. */
export function mapRetiredStatus(r: Pick<ProjectRow, 'status' | 'status_before_archive'>): string | null {
  const k = statusKey(r.status);
  if (k === 'on-track' || k === 'ontrack') return 'active';
  if (k === 'archived' || k === 'archive') {
    const before = r.status_before_archive;
    return before && !projectStatusError(before) ? normalizeProjectStatus(before) : 'active';
  }
  return null;
}

export function plannedChanges(rows: ProjectRow[]): StatusChange[] {
  return rows
    .map((r) => ({ ...r, to: mapRetiredStatus(r) }))
    .filter((r): r is StatusChange => r.to !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

const sha = (changes: StatusChange[]): string => createHash('sha256').update(JSON.stringify(changes)).digest('hex');
const SELECT_ALL = 'SELECT id, name, status, is_archived, status_before_archive FROM projects ORDER BY id';
const sameChange = (a: StatusChange, b: StatusChange): boolean =>
  a.id === b.id && a.status === b.status && a.to === b.to && a.status_before_archive === b.status_before_archive && a.is_archived === b.is_archived;

function printTable(changes: StatusChange[]): void {
  if (!changes.length) { console.log('No project has a retired status. Nothing to change.'); return; }
  console.table(changes.map((c) => ({ id: c.id, name: c.name, is_archived: c.is_archived, status_before_archive: c.status_before_archive, from: c.status, to: c.to })));
}

async function main(): Promise<void> {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.length ? v.join('=') : 'true'];
  }));
  const db = args.db;
  const url = db === 'dev' ? process.env.DATABASE_URL_DEV : db === 'prod' ? process.env.DATABASE_URL_PROD : undefined;
  if (!url) throw new Error('--db=dev or --db=prod is required (and its DATABASE_URL_* must be set).');
  const mode = args.apply ? 'apply' : args.revert ? 'revert' : 'dry-run';
  console.log(`Target: ${db.toUpperCase()} database · mode: ${mode}`);

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (mode === 'dry-run') {
      await client.query('BEGIN READ ONLY');
      const changes = plannedChanges((await client.query<ProjectRow>(SELECT_ALL)).rows);
      await client.query('ROLLBACK');
      printTable(changes);
      if (!args.out) throw new Error('--out=<dir> is required for the dry run (the JSON backup goes there).');
      mkdirSync(resolve(args.out), { recursive: true });
      const file = join(resolve(args.out), `retired-project-statuses-${db}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      const backup: Backup = { db, createdAt: new Date().toISOString(), sha256: sha(changes), changes };
      writeFileSync(file, JSON.stringify(backup, null, 2));
      // Verify: the file parses, its checksum matches, and it holds exactly these rows.
      const back = JSON.parse(readFileSync(file, 'utf8')) as Backup;
      const verified = back.sha256 === sha(back.changes) && back.changes.length === changes.length
        && back.changes.every((c, i) => sameChange(c, changes[i]));
      console.log(`${changes.length} project(s) would change. Backup: ${file}`);
      console.log(`Backup verified: ${verified ? 'YES' : 'NO'} · sha256 ${back.sha256}`);
      if (!verified) process.exitCode = 1;
      return;
    }

    if (!args.backup) throw new Error(`--backup=<file> is required for --${mode}.`);
    const backup = JSON.parse(readFileSync(resolve(args.backup), 'utf8')) as Backup;
    if (backup.db !== db) throw new Error(`Backup was taken on "${backup.db}", not "${db}".`);
    if (backup.sha256 !== sha(backup.changes)) throw new Error('Backup checksum mismatch: the file was altered.');

    await client.query('BEGIN');
    if (mode === 'apply') {
      // Lock, recompute from live data, and require an EXACT match with the backup.
      const live = plannedChanges((await client.query<ProjectRow>(`${SELECT_ALL} FOR UPDATE`)).rows);
      const exact = live.length === backup.changes.length && live.every((c, i) => sameChange(c, backup.changes[i]));
      if (!exact) {
        await client.query('ROLLBACK');
        printTable(live);
        throw new Error('Live rows no longer match the backup (shown above). Nothing was changed. Re-run the dry run.');
      }
      for (const c of backup.changes) {
        const r = await client.query('UPDATE projects SET status = $1 WHERE id = $2 AND status = $3', [c.to, c.id, c.status]);
        if (r.rowCount !== 1) throw new Error(`Row ${c.id} changed during the update. Rolled back.`);
      }
    } else {
      for (const c of backup.changes) {
        const r = await client.query('UPDATE projects SET status = $1 WHERE id = $2 AND status = $3', [c.status, c.id, c.to]);
        console.log(`${c.id}: ${r.rowCount === 1 ? `${c.to} → ${c.status}` : 'skipped (no longer at the mapped status)'}`);
      }
    }
    await client.query('COMMIT');
    printTable(backup.changes);
    console.log(`${mode === 'apply' ? 'Applied' : 'Reverted'} ${backup.changes.length} change(s).`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
}
