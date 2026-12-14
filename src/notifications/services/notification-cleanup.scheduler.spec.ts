import { PrismaService } from '../../database/prisma.service';
import { NotificationCleanupScheduler } from './notification-cleanup.scheduler';

describe('NotificationCleanupScheduler', () => {
  const deleteMany = jest.fn();
  const scheduler = new NotificationCleanupScheduler({
    notification: { deleteMany },
  } as unknown as PrismaService);
  const now = new Date('2026-12-14T03:00:00.000Z');

  beforeEach(() => deleteMany.mockReset());

  it('deletes read rows after 90 days and unread rows after a year', async () => {
    deleteMany
      .mockResolvedValueOnce({ count: 3 })
      .mockResolvedValueOnce({ count: 1 });

    await expect(scheduler.deleteExpired(now)).resolves.toBe(4);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { readAt: { lt: new Date('2026-09-15T03:00:00.000Z') } },
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        readAt: null,
        createdAt: { lt: new Date('2025-12-14T03:00:00.000Z') },
      },
    });
  });

  it('logs and returns 0 when the delete fails', async () => {
    deleteMany.mockRejectedValue(new Error('db down'));
    await expect(scheduler.deleteExpired(now)).resolves.toBe(0);
  });
});
