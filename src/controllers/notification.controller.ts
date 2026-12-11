import { Request, Response } from 'express';
import prisma from '../config/db.js';

export const getNotifications = async (req: Request, res: Response) => {
  try {
    const userId = Number((req as any).userId);
    const { page = 1, limit = 20, filter = 'all' } = req.query;

    // Clamp: a bad value used to 500 (NaN skip) or read an unbounded page.
    const pageNum = Math.max(1, Math.floor(Number(page)) || 1);
    const limitNum = Math.min(100, Math.max(1, Math.floor(Number(limit)) || 20));
    const skip = (pageNum - 1) * limitNum;

    const where: any = { user_id: userId };
    
    if (filter === 'unread') {
      where.is_read = false;
    } else if (filter === 'assignments') {
      where.type = { in: ['assignment', 'reassignment'] };
    } else if (filter === 'mentions') {
      where.type = 'mention';
    } else if (filter === 'status updates') {
      where.type = 'status_change';
    } else if (filter === 'escalations') {
      where.type = 'escalation';
    }

    const [notifications, total] = await Promise.all([
      prisma.notifications.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip,
        take: limitNum,
      }),
      prisma.notifications.count({ where })
    ]);

    const unreadCount = await prisma.notifications.count({
      where: { user_id: userId, is_read: false }
    });

    res.status(200).json({
      notifications,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum)
      },
      unreadCount
    });
  } catch (error) {
    console.error('Error fetching notifications:', error);
    res.status(500).json({ error: 'Failed to fetch notifications' });
  }
};

export const markAsRead = async (req: Request, res: Response) => {
  try {
    const notificationId = Number(req.params.id);
    const userId = Number((req as any).userId);

    if (isNaN(notificationId)) {
      return res.status(400).json({ error: 'Valid Notification ID required' });
    }

    // Ownership is part of the write itself: another user's id (or admin role)
    // matches nothing and gets the same 404 as a missing id.
    const { count } = await prisma.notifications.updateMany({
      where: { id: notificationId, user_id: userId },
      data: { is_read: true }
    });
    if (count === 0) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    // Same response shape as before (other clients may read `notification`).
    const notification = await prisma.notifications.findFirst({ where: { id: notificationId, user_id: userId } });
    res.status(200).json({ success: true, notification });
  } catch (error) {
    console.error('Error marking notification as read:', error);
    res.status(500).json({ error: 'Failed to mark notification as read' });
  }
};

export const markAllAsRead = async (req: Request, res: Response) => {
  try {
    const userId = Number((req as any).userId);

    await prisma.notifications.updateMany({
      where: { user_id: userId, is_read: false },
      data: { is_read: true }
    });

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error marking all notifications as read:', error);
    res.status(500).json({ error: 'Failed to mark all as read' });
  }
};
