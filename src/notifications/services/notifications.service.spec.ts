import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from './notifications.service';

describe('NotificationsService', () => {
  let prisma: {
    notification: {
      count: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
    };
  };
  let service: NotificationsService;
  const latest = new Date('2026-12-14T10:00:00.000Z');

  beforeEach(() => {
    prisma = {
      notification: {
        count: jest.fn().mockResolvedValue(2),
        findFirst: jest.fn().mockResolvedValue({ createdAt: latest }),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    service = new NotificationsService(prisma as unknown as PrismaService);
  });

  it('summarises unread count and newest createdAt', async () => {
    await expect(service.getSummary('u1')).resolves.toEqual({
      unreadCount: 2,
      latestCreatedAt: latest,
    });
    expect(prisma.notification.count).toHaveBeenCalledWith({
      where: { userId: 'u1', readAt: null },
    });
  });

  it('reports a null latestCreatedAt for a user without notifications', async () => {
    prisma.notification.count.mockResolvedValue(0);
    prisma.notification.findFirst.mockResolvedValue(null);
    await expect(service.getSummary('u1')).resolves.toEqual({
      unreadCount: 0,
      latestCreatedAt: null,
    });
  });

  it('lists a page, filtered to unread on request', async () => {
    const row = {
      id: 'n1',
      userId: 'u1',
      type: 'BADGE_EARNED',
      data: { badgeCode: 'CHEF' },
      eventId: 'e1',
      createdAt: latest,
      readAt: null,
    };
    prisma.notification.findMany.mockResolvedValue([row]);
    prisma.notification.count.mockResolvedValue(21);

    const result = await service.list('u1', {
      page: 2,
      limit: 20,
      unreadOnly: true,
    });

    expect(prisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u1', readAt: null },
        skip: 20,
        take: 20,
      }),
    );
    expect(result).toEqual({
      data: [
        {
          id: 'n1',
          type: 'BADGE_EARNED',
          data: { badgeCode: 'CHEF' },
          createdAt: latest,
          readAt: null,
        },
      ],
      total: 21,
      page: 2,
      limit: 20,
      totalPages: 2,
    });
  });

  it('marks one unread notification of the caller as read', async () => {
    await service.markRead('u1', 'n1');
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { id: 'n1', userId: 'u1', readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });

  it('treats an already-read notification as success', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 0 });
    prisma.notification.findFirst
      .mockResolvedValueOnce({ id: 'n1' })
      .mockResolvedValue({ createdAt: latest });
    await expect(service.markRead('u1', 'n1')).resolves.toEqual({
      unreadCount: 2,
      latestCreatedAt: latest,
    });
  });

  it('404s for a missing or foreign notification', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 0 });
    prisma.notification.findFirst.mockResolvedValue(null);
    await expect(service.markRead('u1', 'n1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('marks all unread up to the given time', async () => {
    await service.markAllRead('u1', new Date('2026-12-14T09:00:00.000Z'));
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'u1',
        readAt: null,
        createdAt: { lte: new Date('2026-12-14T09:00:00.000Z') },
      },
      data: { readAt: expect.any(Date) },
    });
  });

  it('marks all unread when no upTo is given', async () => {
    await service.markAllRead('u1');
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });
});
