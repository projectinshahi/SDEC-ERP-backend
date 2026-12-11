import prisma from '../config/db.js';
import { io } from '../socket.js';
import { isVisibleUserStatus } from './userLookup.service.js';

interface CreateNotificationParams {
  userId: number;
  type: 'assignment' | 'status_change' | 'escalation' | 'discussion' | 'mention' | 'attachment' | 'resolution' | 'reassignment' | string;
  title: string;
  message: string;
  entityType: 'blocker' | 'task' | 'bug' | string;
  /** Numeric ids go to entity_id; every id (incl. string ids like projects `prj-…`) is kept in entity_key. */
  entityId: number | string;
  /** The user who caused the event. Never notified about their own action. */
  actorId?: number | null;
}

/**
 * Personal-notification recipient pipeline. Every notification in the app goes
 * through here, so these rules hold everywhere:
 *   • recipients are explicit user ids chosen by the caller from the item's own
 *     relationships (owner / assignee / members / requester / team manager) —
 *     never "everyone with role X";
 *   • invalid ids are dropped and duplicates collapsed (one row per recipient per event);
 *   • the actor is never notified about their own action;
 *   • deactivated / deleted users get nothing.
 */
async function activeRecipients(userIds: Array<number | null | undefined>, actorId?: number | null): Promise<number[]> {
  const ids = [...new Set(userIds.map(Number))].filter((id) => Number.isInteger(id) && id > 0 && id !== Number(actorId));
  if (!ids.length) return [];
  const users = await prisma.users.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
  return users.filter((u) => isVisibleUserStatus(u.status)).map((u) => u.id);
}

async function insert(userId: number, data: Omit<CreateNotificationParams, 'userId' | 'actorId'>) {
  try {
    const entityIdNum = typeof data.entityId === 'string' ? Number(data.entityId) : data.entityId;
    const notification = await prisma.notifications.create({
      data: {
        user_id: userId,
        type: data.type,
        title: data.title,
        message: data.message,
        entity_type: data.entityType,
        entity_id: Number.isInteger(entityIdNum) ? entityIdNum : 0,
        entity_key: data.entityId === null || data.entityId === undefined ? null : String(data.entityId).slice(0, 100),
        is_read: false,
      },
    });
    // Only the recipient's own room (socket identity = signed token, see socket.ts).
    io?.to(`user_${userId}`).emit('new_notification', notification);
    return notification;
  } catch (error) {
    console.error('[NotificationService] Failed to create notification:', error);
    return null;
  }
}

export const notificationService = {
  /** One recipient. Skipped when it is the actor or an inactive user. */
  async createNotification(data: CreateNotificationParams) {
    const { userId, actorId, ...rest } = data;
    try {
      const [to] = await activeRecipients([userId], actorId);
      return to ? insert(to, rest) : null;
    } catch (error) {
      console.error('[NotificationService] Failed to resolve recipient:', error);
      return null;
    }
  },

  /** Several explicit recipients for ONE event: de-duplicated, actor and inactive users removed. */
  async createNotifications(userIds: Array<number | null | undefined>, data: Omit<CreateNotificationParams, 'userId'>) {
    const { actorId, ...rest } = data;
    try {
      const to = await activeRecipients(userIds, actorId);
      return Promise.all(to.map((id) => insert(id, rest)));
    } catch (error) {
      console.error('[NotificationService] Failed to resolve recipients:', error);
      return [];
    }
  },
};

/**
 * Active users whose role set EXPLICITLY grants `key` (exact match). Used only
 * for approval steps, where the people who can act are the recipients. The
 * global-admin bypass is deliberately NOT a grant here: an admin is a recipient
 * only if one of their roles carries the key. `users.role` is a comma-separated
 * list of role names.
 */
export async function permissionHolderIds(key: string): Promise<number[]> {
  const roles = await prisma.$queryRawUnsafe<{ name: string; permissions: unknown }[]>('SELECT name, permissions FROM roles;');
  const granting = new Set(
    roles
      .filter((r) => {
        try {
          const perms = Array.isArray(r.permissions) ? r.permissions : JSON.parse(String(r.permissions ?? '[]'));
          return Array.isArray(perms) && perms.includes(key);
        } catch {
          return false;
        }
      })
      .map((r) => String(r.name).trim().toLowerCase()),
  );
  if (!granting.size) return [];
  const users = await prisma.users.findMany({ where: { status: 'active' }, select: { id: true, role: true } });
  return users
    .filter((u) => String(u.role ?? '').split(',').some((r) => granting.has(r.trim().toLowerCase())))
    .map((u) => u.id);
}

/**
 * Dev Kanban tasks and bugs store the assignee as a NAME string. Resolve it to a
 * user only on an exact (case-insensitive) match against exactly one active user
 * — never a fuzzy/partial match, which would notify the wrong person.
 */
export async function userIdByExactName(name: unknown): Promise<number | null> {
  const n = typeof name === 'string' ? name.trim() : '';
  if (!n || n.toLowerCase() === 'unassigned') return null;
  const users = await prisma.users.findMany({
    where: { name: { equals: n, mode: 'insensitive' } },
    select: { id: true, status: true },
  });
  const active = users.filter((u) => isVisibleUserStatus(u.status));
  return active.length === 1 ? active[0].id : null;
}
