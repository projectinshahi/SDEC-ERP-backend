import prisma from '../config/db.js';
import { notificationService } from './notification.service.js';
import { isVisibleUserStatus } from './userLookup.service.js';

interface LogActivityParams {
  actorUserId: number;
  targetUserId?: number;
  projectId?: string;
  taskId?: string;
  blockerId?: number;
  ticketId?: number;
  leadId?: number;
  dealId?: number;
  type: string;
  description: string;
  /** Structured, type-specific payload (e.g. stage-transition checklist + note). */
  metadata?: unknown;
}

export const activityService = {
  /**
   * Logs a single activity to the activity_logs table
   */
  async logActivity(data: LogActivityParams) {
    try {
      await prisma.activity_logs.create({
        data: {
          actor_user_id: data.actorUserId,
          target_user_id: data.targetUserId,
          project_id: data.projectId,
          task_id: data.taskId,
          blocker_id: data.blockerId,
          ticket_id: data.ticketId,
          lead_id: data.leadId,
          deal_id: data.dealId,
          type: data.type,
          description: data.description,
          metadata: (data.metadata ?? undefined) as any,
        },
      });
    } catch (error) {
      console.error('Failed to log activity:', error);
    }
  },

  /**
   * Parses a text (e.g. task description) for @mentions and logs an activity for each matched user.
   */
  async extractAndLogMentions(
    text: string,
    actorUserId: number,
    projectId?: string,
    taskId?: string,
    contextTitle?: string
  ) {
    if (!text) return;

    // Regex to match @Word or @Name. Note: This simple regex matches @ followed by letters/numbers.
    const mentionRegex = /@([a-zA-Z0-9_]+)/g;
    const matches = [...text.matchAll(mentionRegex)];

    if (matches.length === 0) return;

    const tokens = Array.from(new Set(matches.map((m) => m[1].toLowerCase())));

    try {
      // EXACT matching only. This used to notify every user whose name merely
      // CONTAINED the token (`@an` → every Anand/Sanjana/…, inactive users too).
      // A token now resolves to: the full name written as `@First_Last` /
      // `@FirstLast`, else a first name that belongs to exactly ONE active user.
      // Ambiguous or unknown tokens notify nobody.
      // ponytail: scans all users per mention-bearing message; fine at org scale (tens/hundreds).
      const candidates = (await prisma.users.findMany({ select: { id: true, name: true, status: true } }))
        .filter((u) => u.name && isVisibleUserStatus(u.status));
      const norm = (n: string) => n.trim().toLowerCase().split(/\s+/);
      const resolved = new Map<number, string>();
      for (const t of tokens) {
        const full = candidates.filter((u) => [norm(u.name!).join('_'), norm(u.name!).join('')].includes(t));
        const first = candidates.filter((u) => norm(u.name!)[0] === t);
        for (const u of full.length ? full : first.length === 1 ? first : []) resolved.set(u.id, u.name!);
      }
      resolved.delete(actorUserId); // never notify yourself
      if (!resolved.size) return;

      const actor = await prisma.users.findUnique({ where: { id: actorUserId }, select: { name: true } });
      const description = `${actor?.name || 'Someone'} mentioned you in '${contextTitle || 'a discussion'}'`;

      // Structured target for the click: the task, else a "<Blocker|Bug|Ticket> #<id> Discussion" context.
      const ref = taskId ? null : contextTitle?.match(/^(blocker|bug|ticket) #(\d+)/i);
      const entityType = taskId ? 'task' : ref ? ref[1].toLowerCase() : 'discussion';
      const entityId: number | string = taskId || (ref ? Number(ref[2]) : 0);

      for (const userId of resolved.keys()) {
        await this.logActivity({ actorUserId, targetUserId: userId, projectId, taskId, type: 'mention', description });
        await notificationService.createNotification({
          userId,
          actorId: actorUserId,
          type: 'mention',
          title: 'You were mentioned',
          message: description,
          entityType,
          entityId,
        });
      }
    } catch (error) {
      console.error('Error processing mentions:', error);
    }
  }
};
