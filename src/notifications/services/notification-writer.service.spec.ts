import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { EventType } from '../../events/event-types';
import { NotificationWriterService } from './notification-writer.service';

describe('NotificationWriterService', () => {
  const createMany = jest.fn();
  const prisma = { notification: { createMany } } as unknown as PrismaService;
  const writer = new NotificationWriterService(prisma);

  const event = {
    id: 'evt-1',
    userId: 'u1',
    eventType: EventType.QUEST_COMPLETED,
    metadata: { questId: 'q1', questCode: 'Q1', source: 'API' },
  };

  beforeEach(() => {
    createMany.mockReset().mockResolvedValue({ count: 1 });
  });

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

  it('writes on the caller transaction when given one', async () => {
    const txCreateMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      notification: { createMany: txCreateMany },
    } as unknown as Prisma.TransactionClient;
    await writer.createForEvent(event, tx);
    expect(txCreateMany).toHaveBeenCalledTimes(1);
    expect(createMany).not.toHaveBeenCalled();
  });
});
