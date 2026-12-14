import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  AfterCommitQueue,
  AfterCommitTask,
} from '../../common/after-commit/after-commit.queue';
import { EventType } from '../../events/event-types';
import { userEventEvaluationFailuresTotal } from '../../events/user-event.metrics';
import { metricValue as counterValue } from '../../common/metrics/metric-value.testing';
import { NotificationWriterService } from './notification-writer.service';

describe('NotificationWriterService', () => {
  const createMany = jest.fn();
  const findUnique = jest.fn();
  const prisma = {
    notification: { createMany },
    userEvent: { findUnique },
  } as unknown as PrismaService;
  let queue: AfterCommitQueue;
  let schedule: jest.SpyInstance;
  let writer: NotificationWriterService;

  const event = {
    id: 'evt-1',
    userId: 'u1',
    eventType: EventType.QUEST_COMPLETED,
    metadata: { questId: 'q1', questCode: 'Q1', source: 'API' },
  };
  const tx = {} as Prisma.TransactionClient;

  function scheduledTask(): AfterCommitTask {
    expect(schedule).toHaveBeenCalledTimes(1);
    const [tasks] = schedule.mock.calls[0] as [AfterCommitTask[]];
    expect(tasks).toHaveLength(1);
    return tasks[0];
  }

  beforeEach(() => {
    createMany.mockReset().mockResolvedValue({ count: 1 });
    findUnique.mockReset().mockResolvedValue({ id: 'evt-1' });
    queue = new AfterCommitQueue();
    // Captured, not run: the queue's own backoff is covered by its spec.
    schedule = jest.spyOn(queue, 'schedule').mockImplementation(() => {});
    writer = new NotificationWriterService(prisma, queue);
  });

  describe('createForEvent', () => {
    it('writes one notification per notifiable event, skipping duplicates', async () => {
      await expect(writer.createForEvent(event)).resolves.toBe(true);
      expect(createMany).toHaveBeenCalledWith({
        data: [
          {
            userId: 'u1',
            type: EventType.QUEST_COMPLETED,
            data: { questId: 'q1', questCode: 'Q1' },
            eventId: 'evt-1',
          },
        ],
        skipDuplicates: true,
      });
    });

    it('reports false when the row already existed', async () => {
      createMany.mockResolvedValue({ count: 0 });
      await expect(writer.createForEvent(event)).resolves.toBe(false);
    });

    it('ignores events that are not notifiable', async () => {
      await expect(
        writer.createForEvent({ ...event, eventType: EventType.MEAL_LOGGED }),
      ).resolves.toBe(false);
      expect(createMany).not.toHaveBeenCalled();
    });
  });

  describe('notifyForEvent', () => {
    it('writes right away without a transaction', async () => {
      await writer.notifyForEvent(event);
      expect(createMany).toHaveBeenCalledTimes(1);
      expect(schedule).not.toHaveBeenCalled();
    });

    it('logs and counts a failed write instead of throwing', async () => {
      createMany.mockRejectedValue(new Error('boom'));
      const labels = {
        stage: 'notifications',
        event_type: EventType.QUEST_COMPLETED,
      };
      const before = await counterValue(
        userEventEvaluationFailuresTotal,
        labels,
      );

      await expect(writer.notifyForEvent(event)).resolves.toBeUndefined();

      expect(await counterValue(userEventEvaluationFailuresTotal, labels)).toBe(
        before + 1,
      );
    });

    it('defers to after the commit inside a transaction, never touching it', async () => {
      await writer.notifyForEvent(event, tx);
      expect(createMany).not.toHaveBeenCalled();

      const task = scheduledTask();
      await expect(task.confirm!()).resolves.toBe(true);
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: 'evt-1' },
        select: { id: true },
      });
      await task.run();
      expect(createMany).toHaveBeenCalledTimes(1);
    });

    it('is not confirmed while the event is invisible (rolled back)', async () => {
      findUnique.mockResolvedValue(null);
      await writer.notifyForEvent(event, tx);
      await expect(scheduledTask().confirm!()).resolves.toBe(false);
    });
  });
});
