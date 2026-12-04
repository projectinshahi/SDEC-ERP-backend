/**
 * Project designation: how a user is presented on project assignments and in the
 * Projects report (e.g. "Developer"). Separate from the system role, which only
 * controls permissions: a user can hold the `admin` role and be a Developer.
 * Stored in users.project_designation (NULL = not set).
 */
export const PROJECT_DESIGNATIONS = ['Developer', 'Project Manager', 'Designer', 'Tester', 'Other'] as const;

/**
 * Parses a project_designation request value: `undefined` = not sent (leave the
 * stored value unchanged), null / '' = clear it, a listed designation (any case)
 * = its canonical spelling. Anything else is an error.
 */
export function parseProjectDesignation(v: unknown): { value: string | null | undefined } | { error: string } {
  if (v === undefined) return { value: undefined };
  if (v === null || (typeof v === 'string' && v.trim() === '')) return { value: null };
  const match = typeof v === 'string' ? PROJECT_DESIGNATIONS.find((d) => d.toLowerCase() === v.trim().toLowerCase()) : undefined;
  return match ? { value: match } : { error: `Project designation must be one of: ${PROJECT_DESIGNATIONS.join(', ')}` };
}

/**
 * The ERP's own system account, seeded by initDb with this login email. It sits
 * on projects for administrative access and is never a real project member.
 * Identified by its unique email: its id differs per database and its display
 * name has varied ('ERP Admin' in production, 'admin' in development).
 */
export const ERP_ADMIN_EMAIL = 'admin@gmail.com';
export const isErpAdminAccount = (email?: string | null): boolean => (email ?? '').trim().toLowerCase() === ERP_ADMIN_EMAIL;
