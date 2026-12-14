import { PrismaClient } from '@prisma/client';
import { ModuleRef } from '@nestjs/core';
import { NotFoundException } from '@nestjs/common';
import { execSync } from 'child_process';
import { PrismaService } from '../src/database/prisma.service';
import { EventSource, EventType } from '../src/events/event-types';
import { UserEventService } from '../src/events/services/user-event.service';
import { RulesService } from '../src/rules/rules.service';
import { NotificationWriterService } from '../src/notifications/services/notification-writer.service';
import { NotificationsService } from '../src/notifications/services/notifications.service';
import { NotificationCleanupScheduler } from '../src/notifications/services/notification-cleanup.scheduler';
import { AfterCommitQueue } from '../src/common/after-commit/after-commit.queue';

const testDbUrl = process.env.TEST_DATABASE_URL;
const describeWithDb = testDbUrl ? describe : describe.skip;

const P = 'NOTIF';

describeWithDb('notifications (integration)', () => {
  let prisma: PrismaClient;
  let recorder: UserEventService;
  let queue: AfterCommitQueue;
  let notifications: NotificationsService;
  let cleanup: NotificationCleanupScheduler;
  let userCount = 0;

  async function newUser(): Promise<string> {
    userCount += 1;
    const user = await prisma.user.create({
      data: {
        keycloakId: `${P}-${userCount}`,
        email: `${P.toLowerCase()}-${userCount}@example.com`,
      },
    });
    return user.id;
  }

  function completeQuest(userId: string, questId: string) {
    return {
      userId,
      eventType: EventType.QUEST_COMPLETED,
      source: EventSource.QUEST,
      metadata: { questId, questCode: `${P}_Q`, source: 'API', body: {} },
      idempotencyKey: `quest-completed:${userId}:${questId}`,
    };
  }

  beforeAll(async () => {
    if (!testDbUrl || !/test/i.test(testDbUrl)) {
      throw new Error(`Refusing to run against a non-test DB: ${testDbUrl}`);
    }
    execSync('npx prisma migrate deploy', {
      env: { ...process.env, DATABASE_URL: testDbUrl },
      stdio: 'pipe',
    });
    prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
    const db = prisma as unknown as PrismaService;
    await prisma.user.deleteMany({ where: { keycloakId: { startsWith: P } } });

    const absent = {
      get: () => {
        throw new Error('not mounted');
      },
    } as unknown as ModuleRef;
    queue = new AfterCommitQueue();
    recorder = new UserEventService(
      db,
      { evaluateUserEvent: () => Promise.resolve() } as unknown as RulesService,
      absent,
      new NotificationWriterService(db, queue),
    );
    notifications = new NotificationsService(db);
    cleanup = new NotificationCleanupScheduler(db);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { keycloakId: { startsWith: P } } });
    await prisma.$disconnect();
  });

  it('notifies a fresh notifiable event once, with allowlisted data', async () => {
    const userId = await newUser();
    const { event } = await recorder.record(completeQuest(userId, 'q-1'));
    await recorder.record(completeQuest(userId, 'q-1'));

    const rows = await prisma.notification.findMany({ where: { userId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: EventType.QUEST_COMPLETED,
      eventId: event.id,
      data: { questId: 'q-1', questCode: `${P}_Q` },
      readAt: null,
    });
  });

  it('does not notify for events outside the allowlist', async () => {
    const userId = await newUser();
    await recorder.record({
      userId,
      eventType: EventType.QUEST_UPDATED,
      source: EventSource.QUEST,
      metadata: { questId: 'q-1' },
    });
    expect(await prisma.notification.count({ where: { userId } })).toBe(0);
  });

  // The rolled-back task is only skipped once the queue's confirm backoff
  // (about 4 s) runs out.
  it('writes after the caller transaction commits, and not on rollback', async () => {
    const userId = await newUser();

    await prisma.$transaction(async (tx) => {
      await recorder.record(completeQuest(userId, 'q-ok'), tx);
      // Nothing on the caller's transaction.
      expect(await tx.notification.count({ where: { userId } })).toBe(0);
    });
    await expect(
      prisma.$transaction(async (tx) => {
        await recorder.record(completeQuest(userId, 'q-rollback'), tx);
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    await queue.awaitIdle();

    const rows = await prisma.notification.findMany({ where: { userId } });
    expect(rows.map((r) => (r.data as { questId: string }).questId)).toEqual([
      'q-ok',
    ]);
  }, 15_000);

  it('tracks read state per user through the service', async () => {
    const userId = await newUser();
    const other = await newUser();
    await recorder.record(completeQuest(userId, 'q-a'));
    await recorder.record(completeQuest(userId, 'q-b'));
    await recorder.record(completeQuest(other, 'q-a'));

    const before = await notifications.getSummary(userId);
    expect(before.unreadCount).toBe(2);

    const { data } = await notifications.list(userId, { page: 1, limit: 20 });
    expect(data).toHaveLength(2);

    const afterOne = await notifications.markRead(userId, data[0].id);
    expect(afterOne.unreadCount).toBe(1);
    // Idempotent.
    expect((await notifications.markRead(userId, data[0].id)).unreadCount).toBe(
      1,
    );
    // Another user's notification is not visible.
    await expect(notifications.markRead(other, data[1].id)).rejects.toThrow(
      NotFoundException,
    );

    const unread = await notifications.list(userId, {
      page: 1,
      limit: 20,
      unreadOnly: true,
    });
    expect(unread.data.map((n) => n.id)).toEqual([data[1].id]);

    // A cutoff before everything marks nothing.
    const none = await notifications.markAllRead(userId, new Date(0));
    expect(none.unreadCount).toBe(1);
    const all = await notifications.markAllRead(userId);
    expect(all.unreadCount).toBe(0);
    expect((await notifications.getSummary(other)).unreadCount).toBe(1);
  });

  it('deletes notifications past retention', async () => {
    const userId = await newUser();
    const old = new Date('2020-01-01T00:00:00.000Z');
    await prisma.notification.createMany({
      data: [
        { userId, type: 'X', createdAt: old, readAt: old },
        { userId, type: 'X', createdAt: old },
        { userId, type: 'X' },
      ],
    });

    await cleanup.deleteExpired();

    expect(await prisma.notification.count({ where: { userId } })).toBe(1);
  });
});
