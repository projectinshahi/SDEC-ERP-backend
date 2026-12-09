import { Request, Response } from 'express';
import prisma from '../config/db.js';
import { isGlobalAdmin } from '../utils/roles.js';
import { permissionsForRoles } from '../middleware/auth.middleware.js';
import { ACTIVITY_REQUIREMENT_SQL, visibleActivityRequirements } from '../utils/activityAccess.js';

const FEED_SIZE = 20;

export const getActivityFeed = async (req: Request, res: Response) => {
  try {
    const userId = Number((req as any).userId);

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // Global admins (Founder / Super Admin) get the org-wide recent activity
    // feed (unrestricted read). Everyone else is scoped to activity they acted
    // on / were targeted by / belongs to a project they're a member of — so a
    // Founder, who is a member of no projects, still sees a populated feed.
    const include = { actor: { select: { id: true, name: true, role: true } } };
    if (isGlobalAdmin((req as any).userRole)) {
      const activities = await prisma.activity_logs.findMany({
        include,
        orderBy: { created_at: 'desc' },
        take: FEED_SIZE
      });
      return res.status(200).json(activities);
    }

    // Everyone else: that same scope AND the row's module permission, both applied
    // in SQL, so LIMIT returns the newest rows this user may actually see. A row from
    // a module the user holds no read permission for contributes nothing — not even
    // their own actions or assignments there; unclassified rows never match.
    const permissions = await permissionsForRoles((req as any).userRoleNames || [(req as any).userRole]);
    const allowed = visibleActivityRequirements(permissions);
    const visible = await prisma.$queryRaw<{ id: number }[]>`
      SELECT a.id FROM activity_logs a
      LEFT JOIN tickets t ON t.id = a.ticket_id
      WHERE (a.actor_user_id = ${userId} OR a.target_user_id = ${userId}
             OR a.project_id IN (SELECT project_id FROM project_members WHERE user_id = ${userId}))
        AND ${ACTIVITY_REQUIREMENT_SQL} = ANY(${allowed}::text[])
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ${FEED_SIZE}`;
    const activities = await prisma.activity_logs.findMany({
      where: { id: { in: visible.map((r) => r.id) } },
      include,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });

    res.status(200).json(activities);
  } catch (error) {
    console.error('Error fetching activity feed:', error);
    res.status(500).json({ error: 'Failed to fetch activity feed' });
  }
};

export const clearActivityFeed = async (req: Request, res: Response) => {
  try {
    const userId = Number((req as any).userId);

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // We only clear activities where the user is the target or actor, 
    // or those that are strictly project activities the user could see.
    // However, project activities are shared. 
    // Usually, "clearing" a feed means we just hide it for the user, but since we don't have a user-specific "read/hidden" state table,
    // deleting them might delete them for everyone if it's a project activity.
    // Instead of full deletion of shared logs, we can just delete logs specifically targeted to them or where they are the actor.
    // Or we delete all logs where they are the actor or target. 
    await prisma.activity_logs.deleteMany({
      where: {
        OR: [
          { actor_user_id: userId },
          { target_user_id: userId }
        ]
      }
    });

    res.status(200).json({ success: true, message: 'Activity feed cleared' });
  } catch (error) {
    console.error('Error clearing activity feed:', error);
    res.status(500).json({ error: 'Failed to clear activity feed' });
  }
};
