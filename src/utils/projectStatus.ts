/**
 * Project lifecycle status vocabulary: pure (no DB), shared by the project
 * controller, the AI assistant tool and the retired-status mapping script.
 * Mirrors erp-frontend/lib/projects/projectStatus.ts; src/projectStatusCounts.selfcheck.ts
 * compares the two.
 */

// ── Project lifecycle status ────────────────────────────────────────────────
// Canonical statuses (mirror erp-frontend/lib/projects/projectStatus.ts), stored
// lowercase/hyphenated. Archiving is a separate FLAG (is_archived), not a status:
// an archived project keeps its real status.
const PROJECT_STATUS_LABELS: Record<string, string> = {
  active: 'Active', delayed: 'Delayed', 'on-hold': 'On Hold', uat: 'UAT',
  completed: 'Completed', planning: 'Planning', 'at-risk': 'At Risk', cancelled: 'Cancelled',
};
const PROJECT_STATUS_SYNONYMS: Record<string, string> = {
  active: 'active', 'in-progress': 'active', ongoing: 'active', inprogress: 'active',
  delayed: 'delayed', overdue: 'delayed',
  'on-hold': 'on-hold', onhold: 'on-hold', hold: 'on-hold', paused: 'on-hold',
  uat: 'uat', 'user-acceptance-testing': 'uat', 'in-uat': 'uat',
  completed: 'completed', complete: 'completed', done: 'completed', closed: 'completed',
  planning: 'planning', planned: 'planning', new: 'planning', draft: 'planning', backlog: 'planning', todo: 'planning', 'not-started': 'planning',
  'at-risk': 'at-risk', atrisk: 'at-risk', risk: 'at-risk',
  cancelled: 'cancelled', canceled: 'cancelled',
};
// Retired Dec 2026. Never accepted as a new value. Rows not yet mapped by
// src/scripts/migrateRetiredProjectStatuses.ts still READ as Active (the
// normalizeProjectStatus fallback), so nothing breaks before the mapping runs.
const RETIRED_PROJECT_STATUSES = new Set(['on-track', 'ontrack', 'archived', 'archive']);
export const statusKey = (raw?: string | null): string => String(raw ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');

export function normalizeProjectStatus(raw?: string | null): string {
  return PROJECT_STATUS_SYNONYMS[statusKey(raw)] || 'active';
}

export interface ProjectStatusCounts {
  total: number; active: number; delayed: number; onHold: number; uat: number;
  completed: number; planning: number; atRisk: number; cancelled: number;
  /** How many of `total` carry the archive FLAG. Informational, not a status bucket. */
  archived: number;
}
const STATUS_COUNT_KEY: Record<string, Exclude<keyof ProjectStatusCounts, 'total' | 'archived'>> = {
  active: 'active', delayed: 'delayed', 'on-hold': 'onHold', uat: 'uat', completed: 'completed',
  planning: 'planning', 'at-risk': 'atRisk', cancelled: 'cancelled',
};
/**
 * Projects per SAVED status (never derived from dates). The eight status buckets
 * are mutually exclusive and sum to `total`; archived projects count under their
 * real status. Mirrors the frontend's countProjectStatuses (Dev tabs, PDF); the
 * Master Dashboard cards use this.
 */
export function countProjectStatuses(rows: ReadonlyArray<{ status?: string | null; is_archived?: boolean | null }>): ProjectStatusCounts {
  const c: ProjectStatusCounts = { total: rows.length, active: 0, delayed: 0, onHold: 0, uat: 0, completed: 0, planning: 0, atRisk: 0, cancelled: 0, archived: 0 };
  for (const p of rows) {
    c[STATUS_COUNT_KEY[normalizeProjectStatus(p.status)]]++;
    if (p.is_archived) c.archived++;
  }
  return c;
}

/** Why `raw` can't be saved as a project status, or null when it can. */
export function projectStatusError(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return 'A valid project status is required';
  if (RETIRED_PROJECT_STATUSES.has(statusKey(raw))) return `"${raw.trim()}" is no longer a project status`;
  return statusKey(raw) in PROJECT_STATUS_SYNONYMS ? null : 'A valid project status is required';
}
/** True when `raw` names a status that may be saved (retired and unknown values are not). */
export const isKnownProjectStatus = (raw: string): boolean => projectStatusError(raw) === null;
export const projectStatusLabel = (raw?: string | null): string => PROJECT_STATUS_LABELS[normalizeProjectStatus(raw)];

/** The reason stored on a project_status_changed row (metadata.reason), or null. */
export function statusReasonOf(metadata: unknown): string | null {
  const r = metadata && typeof metadata === 'object' ? (metadata as { reason?: unknown }).reason : null;
  return typeof r === 'string' && r.trim() ? r.trim() : null;
}
