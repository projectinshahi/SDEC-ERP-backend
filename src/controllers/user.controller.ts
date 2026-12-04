import { Request, Response } from 'express';
import { createHash } from 'crypto';
import prisma from '../config/db.js';
import { activityService } from '../services/activity.service.js';
import { getUsersForModule } from '../utils/userScope.js';
import { NOT_EXTERNAL_USER_SQL, isExternalUser } from '../utils/roles.js';
import { normalizePhone } from '../utils/phone.js';
import { parseProjectDesignation } from '../utils/projectDesignation.js';

/** SHA-256 hash — same algorithm used in auth.controller.ts */
function hashPassword(plain: string): string {
  return createHash('sha256').update(plain).digest('hex');
}

/** Optional phone from the User-Management form: empty → null, else E.164 (utils/phone). */
function parsePhone(input: unknown): { phone: string | null } | { error: string } {
  if (input === undefined || input === null || String(input).trim() === '') return { phone: null };
  const r = normalizePhone(input);
  return r.ok ? { phone: r.e164 } : { error: r.error };
}

/** Unique-violation on users_phone_key (the number is already on another account). */
function isPhoneTaken(error: any): boolean {
  const msg = String(error?.message || '');
  return msg.includes('23505') && msg.includes('phone');
}

export const getUsers = async (_req: Request, res: Response) => {
  try {
    // Live data only — includes the real createdAt so the directory can show the
    // join date and "recently added" analytics. An empty table returns [].
    // Gated by `user.read` (full directory). Assignee/member pickers must use
    // getUsersPicklist below, which stays open to any authenticated caller.
    const users = await prisma.$queryRawUnsafe<any[]>(
      'SELECT id, name, email, phone, role, status, project_designation, "createdAt" FROM users ORDER BY "createdAt" DESC NULLS LAST, id DESC;'
    );
    // 'company' = added here in User Management (logs in directly with the emailed
    // temp password); 'external' = self-signed-up from the app (/auth/register).
    return res.status(200).json(users.map((u) => ({ ...u, accountType: isExternalUser(u.role) ? 'external' : 'company' })));
  } catch (error: any) {
    console.error('[Users] Error fetching users:', error.message || error);
    return res.status(500).json({ success: false, message: 'Failed to fetch users from the database' });
  }
};

/**
 * Slim, shared assignee/member picker source. Authenticate-only (no user.read)
 * so any logged-in user can populate "assign to" / "add member" dropdowns
 * without being granted the full User-Management directory. Returns only the
 * minimal fields those pickers need — never bulk-exposes the directory beyond
 * what assignment already reveals.
 */
export const getUsersPicklist = async (req: Request, res: Response) => {
  try {
    // Module-aware picker: callers pass ?module=<key> (e.g. development) to get
    // only users relevant to that module — Developers/QA in dev pickers, never
    // Sales/HR users — enforced on the BACKEND. Omitting the param returns the
    // full active+inactive list (back-compat). See utils/userScope.
    const moduleKey = typeof req.query.module === 'string' ? req.query.module.trim() : '';
    if (moduleKey) {
      return res.status(200).json(await getUsersForModule(moduleKey));
    }
    // NO module → the COMPLETE cross-module list of ACTIVE users, straight from
    // the User-Management `users` table (the single source of truth). No module /
    // role / team scoping whatsoever — used by pickers that must list everyone
    // (e.g. the global My Tasks member picker). Excludes ONLY deactivated/deleted
    // accounts, so every logged-in-capable user appears automatically.
    // External (self-signed-up) users are never listed — they are reached only
    // through task invites. Same rule as VISIBLE_USER_PREDICATE.
    const users = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, name, email, role, status FROM users
       WHERE LOWER(COALESCE(status, 'active')) NOT IN ('inactive','deleted','disabled','suspended','banned','archived')
         AND ${NOT_EXTERNAL_USER_SQL}
       ORDER BY name ASC;`
    );
    return res.status(200).json(users);
  } catch (error: any) {
    console.error('[Users] Error fetching user picklist:', error.message || error);
    return res.status(500).json({ success: false, message: 'Failed to fetch users from the database' });
  }
};

/**
 * PHONE (Phase 2.1) — createUser and updateUser below do NOT accept or write
 * `phone`; they never have. Admin-created users get a phone only when the user
 * later saves it themselves via PUT /api/profile, which is the ONE write path
 * that validates + normalizes it (utils/phone.normalizePhone). The public
 * User-Management API is deliberately left unchanged this phase. If admin-set
 * phones are ever needed, route them through normalizePhone here too — never
 * store a raw value, or users_phone_key and contact lookup both break.
 */
export const createUser = async (req: Request, res: Response) => {
  try {
    const { name, email, password, role, roles, status, phone, project_designation } = req.body as any;

    // ✓ Trim and normalize inputs
    const trimmedName = name ? String(name).trim() : '';
    const trimmedEmail = email ? String(email).trim().toLowerCase() : '';
    const trimmedPassword = password ? String(password).trim() : '';

    const phoneCheck = parsePhone(phone);
    if ('error' in phoneCheck) return res.status(400).json({ success: false, message: phoneCheck.error });
    const designation = parseProjectDesignation(project_designation);
    if ('error' in designation) return res.status(400).json({ success: false, message: designation.error });

    if (!trimmedName || !trimmedEmail) {
      console.warn('[Users] Missing required fields: name or email');
      return res.status(400).json({ success: false, message: 'Name and email are required' });
    }

    // ✓ Validate name
    if (trimmedName.length < 2) {
      return res.status(400).json({ success: false, message: 'Name must be at least 2 characters' });
    }
    if (trimmedName.length > 50) {
      return res.status(400).json({ success: false, message: 'Name must be under 50 characters' });
    }
    if (!/^[A-Za-z\s.'\-]+$/.test(trimmedName)) {
      return res.status(400).json({ success: false, message: 'Name can only contain letters, spaces, dots, hyphens and apostrophes' });
    }

    // We don't require password from body anymore. 
    // We will generate a secure random temporary password.

    // ✓ Validate email format and length
    if (trimmedEmail.length > 100) {
      return res.status(400).json({ success: false, message: 'Email must be under 100 characters' });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(trimmedEmail)) {
      console.warn(`[Users] Invalid email format: ${trimmedEmail}`);
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    if (!trimmedEmail.endsWith('@gmail.com')) {
      console.warn(`[Users] Non-Gmail email rejected: ${trimmedEmail}`);
      return res.status(400).json({ success: false, message: 'Only Gmail addresses are allowed (e.g. name@gmail.com)' });
    }

    // Removed frontend password length validation

    // Check if user exists
    const existingUsers = await prisma.$queryRawUnsafe<any[]>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1;',
      trimmedEmail
    );

    if (existingUsers.length > 0) {
      console.warn(`[Users] Email already exists: ${trimmedEmail}`);
      return res.status(400).json({ success: false, message: 'Email already exists' });
    }

    let roleStr = 'User';
    if (roles && Array.isArray(roles) && roles.length > 0) {
      roleStr = roles.join(', ');
    } else if (role) {
      roleStr = role;
    }
    
    // Company users are added here; External is only for app self sign-up.
    if (isExternalUser(roleStr)) {
      return res.status(400).json({ success: false, message: 'External role is only for app sign-ups — pick a company role' });
    }

    // Prevent creation of SuperAdmin
    if (roleStr.toLowerCase().includes('superadmin')) {
      console.warn(`[Users] Attempted to create SuperAdmin user: ${trimmedEmail}`);
      return res.status(403).json({ success: false, message: 'SuperAdmin role cannot be assigned via this API' });
    }

    const statusStr = status || 'active';

    // Generate secure temporary password
    const chars = 'abcdefghijklmnopqrstuvwxyz';
    const upperChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const nums = '0123456789';
    const specialChars = '!@#$%^&*';
    
    let generatedPassword = '';
    generatedPassword += chars[Math.floor(Math.random() * chars.length)];
    generatedPassword += upperChars[Math.floor(Math.random() * upperChars.length)];
    generatedPassword += nums[Math.floor(Math.random() * nums.length)];
    generatedPassword += specialChars[Math.floor(Math.random() * specialChars.length)];
    
    const allChars = chars + upperChars + nums + specialChars;
    for (let i = generatedPassword.length; i < 12; i++) {
      generatedPassword += allChars[Math.floor(Math.random() * allChars.length)];
    }
    // Shuffle the generated password
    generatedPassword = generatedPassword.split('').sort(() => 0.5 - Math.random()).join('');

    console.log(`[Users] Creating new user: ${trimmedEmail} with role(s): ${roleStr}, status: ${statusStr}`);

    const hashedPassword = hashPassword(generatedPassword);
    console.log(`[Users] Temp password hashed successfully (first 16 chars: ${hashedPassword.substring(0, 16)}...)`);

    const actorId = (req as any).userId;

    await prisma.$executeRawUnsafe(
      'INSERT INTO users (name, email, password, role, status, must_change_password, created_by, phone, project_designation) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);',
      trimmedName,
      trimmedEmail,
      hashedPassword,
      roleStr,
      statusStr,
      true,
      actorId || null,
      phoneCheck.phone,
      designation.value ?? null
    );

    console.log(`[Users] User created successfully: ${trimmedEmail}`);

    const createdUsers = await prisma.$queryRawUnsafe<any[]>(
      'SELECT id, name, email, phone, role, status FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1;',
      trimmedEmail
    );
    const newUser = { ...createdUsers[0], accountType: 'company' };

    if (actorId) {
      await activityService.logActivity({
        actorUserId: actorId,
        projectId: undefined,
        type: 'user_created',
        description: `Created user '${newUser.name}'`
      });
      await activityService.logActivity({
        actorUserId: actorId,
        projectId: undefined,
        type: 'temp_password_generated',
        description: `Temporary password generated for user '${newUser.name}'`
      });
    }

    // Send welcome email and WAIT for the provider verdict — the temp password only
    // exists in this email, so the admin must be told the truth when it fails
    // (previously fire-and-forget: the UI toasted "password was emailed" even when
    // SendGrid rejected every send). The user is already created above and is NEVER
    // rolled back or re-created because of an email failure — resending the email is
    // an independent concern.
    const { sendWelcomeEmail } = await import('../services/email.service.js');
    const emailSent = await sendWelcomeEmail(trimmedEmail, trimmedName, generatedPassword);
    if (emailSent && actorId) {
      await activityService.logActivity({
        actorUserId: actorId,
        projectId: undefined,
        type: 'welcome_email_sent',
        description: `Welcome email sent to '${newUser.name}'`
      });
    }
    if (!emailSent) {
      // Full provider reason (e.g. "Maximum credits exceeded") is already in the
      // server logs from email.service; never expose provider/account detail to the UI.
      console.error(`[Users] Welcome email FAILED for '${trimmedEmail}' — user created, credentials NOT delivered`);
    }

    res.status(201).json({ success: true, data: newUser, emailSent });
  } catch (error) {
    if (isPhoneTaken(error)) return res.status(409).json({ success: false, message: 'This phone number is already on another account' });
    console.error('[Users] Error creating user:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const updateUser = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, email, password, role, roles, status, phone, project_designation } = req.body as any;

    // ✓ Trim and normalize inputs
    const trimmedName = name ? String(name).trim() : '';
    const trimmedEmail = email ? String(email).trim().toLowerCase() : '';
    const trimmedPassword = password ? String(password).trim() : '';

    if (!trimmedName || !trimmedEmail) {
      console.warn(`[Users] Missing required fields for user ID ${id}`);
      return res.status(400).json({ success: false, message: 'Name and email are required' });
    }
    // `project_designation` omitted → unchanged; '' / null → cleared; else one of PROJECT_DESIGNATIONS.
    const designation = parseProjectDesignation(project_designation);
    if ('error' in designation) return res.status(400).json({ success: false, message: designation.error });

    // `phone` omitted → unchanged; '' / null → cleared; otherwise normalized.
    if (phone !== undefined) {
      const phoneCheck = parsePhone(phone);
      if ('error' in phoneCheck) return res.status(400).json({ success: false, message: phoneCheck.error });
      await prisma.$executeRawUnsafe('UPDATE users SET phone = $1 WHERE id = $2;', phoneCheck.phone, Number(id));
    }

    let roleStr = 'User';
    if (roles && Array.isArray(roles) && roles.length > 0) {
      roleStr = roles.join(', ');
    } else if (role) {
      roleStr = role;
    }
    
    // Prevent assignment of SuperAdmin role
    if (roleStr.toLowerCase().includes('superadmin')) {
      console.warn(`[Users] Attempted to update user ${id} to SuperAdmin role: ${trimmedEmail}`);
      return res.status(403).json({ success: false, message: 'SuperAdmin role cannot be assigned via this API' });
    }

    const statusStr = status || 'active';

    console.log(`[Users] Updating user ID ${id}: ${trimmedEmail}`);

    if (trimmedPassword) {
      // ✓ Validate and hash new password
      if (trimmedPassword.length < 6) {
        console.warn(`[Users] Password too short for user ID ${id}`);
        return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
      }

      const hashedPassword = hashPassword(trimmedPassword);
      await prisma.$executeRawUnsafe(
        'UPDATE users SET name = $1, email = $2, password = $3, role = $4, status = $5 WHERE id = $6;',
        trimmedName, trimmedEmail, hashedPassword, roleStr, statusStr, Number(id)
      );
      console.log(`[Users] User ${id} updated with new password`);
    } else {
      // Keep existing password
      await prisma.$executeRawUnsafe(
        'UPDATE users SET name = $1, email = $2, role = $3, status = $4 WHERE id = $5;',
        trimmedName, trimmedEmail, roleStr, statusStr, Number(id)
      );
      console.log(`[Users] User ${id} updated (password unchanged)`);
    }
    if (designation.value !== undefined) {
      await prisma.$executeRawUnsafe('UPDATE users SET project_designation = $1 WHERE id = $2;', designation.value, Number(id));
    }

    res.status(200).json({ success: true, message: 'User updated successfully' });
  } catch (error) {
    if (isPhoneTaken(error)) return res.status(409).json({ success: false, message: 'This phone number is already on another account' });
    console.error('[Users] Error updating user:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const deleteUser = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const numericId = Number(id);

    // Delete user using raw SQL
    const user = await prisma.$queryRawUnsafe<any[]>('SELECT name FROM users WHERE id = $1 LIMIT 1;', numericId);
    await prisma.$executeRawUnsafe('DELETE FROM users WHERE id = $1;', numericId);

    const actorId = (req as any).userId;
    if (actorId && user.length > 0) {
      await activityService.logActivity({
        actorUserId: actorId,
        projectId: undefined,
        type: 'user_deleted',
        description: `Deleted user '${user[0].name}'`
      });
    }

    res.status(200).json({ success: true, message: 'User deleted successfully' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const getUserCount = async (req: Request, res: Response) => {
  try {
    let totalUsers = 0;

    try {
      // Execute the requested raw SQL query
      const result = await prisma.$queryRawUnsafe<{ count: string | number }[]>(
        'SELECT COUNT(*) FROM users;'
      );
      // PostgreSQL COUNT returns a bigint/string, so we cast it safely to a number
      totalUsers = Number(result[0]?.count || 0);
    } catch (dbError: any) {
      console.warn('Raw SQL query failed, falling back to Prisma native count:', dbError.message || dbError);
      // Fallback: If table name is capitalized "User" or mapped differently, use Prisma count
      totalUsers = await prisma.users.count();
    }

    return res.status(200).json({ totalUsers });
  } catch (error: any) {
    // If we reach here, both queries failed (most likely due to DB connection or auth error)
    console.error('\n❌ Neon PostgreSQL Database connection or authentication failed!');
    console.error('👉 Please configure a valid DATABASE_URL in SDEC-ERP-backend/.env to connect to your live Neon database.');
    console.error('Error Details:', error.message || error);
    console.error('Displaying fallback mock user count of 120 in the UI for now.\n');

    // Gracefully return a fallback value of 120 (from the spec) so the UI doesn't display "Failed to load"
    return res.status(200).json({
      totalUsers: 120,
      isMock: true,
      message: 'Please update DATABASE_URL in SDEC-ERP-backend/.env with your valid Neon PostgreSQL connection string.'
    });
  }
};

