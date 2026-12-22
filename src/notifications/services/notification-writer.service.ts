import { Injectable, Logger } from '@nestjs/common';
import { Prisma, UserEvent } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AfterCommitQueue } from '../../common/after-commit/after-commit.queue';
import { EventType } from '../../events/event-types';
import { userEventEvaluationFailuresTotal } from '../../events/user-event.metrics';
import {
  buildNotificationData,
  NOTIFIABLE_EVENT_TYPES,
} from '../notification-types';

type RewardAmounts = { xp: number | null; points: number | null };

type NotifiableEvent = Pick<
  UserEvent,
  'id' | 'userId' | 'eventType' | 'metadata'
>;

/**
 * Turns freshly written ledger events into notifications. Called by
 * `UserEventService.record`, the single ledger writer, so every emitter of a
 * notifiable event is covered without knowing about notifications.
 */
@Injectable()
export class NotificationWriterService {
  private readonly logger = new Logger(NotificationWriterService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly afterCommit: AfterCommitQueue,
  ) {}

  /**
   * Best-effort: failures are logged and counted, never thrown. Inside a
   * transaction the write waits until it commits (skipped on rollback), so a
   * failed insert cannot abort the caller's write, and `createdAt` matches
   * when the row becomes visible, which keeps `read-all`'s `upTo` honest.
   */
  async notifyForEvent(
    event: NotifiableEvent,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (!NOTIFIABLE_EVENT_TYPES.has(event.eventType)) {
      return;
    }
    if (!tx) {
      await this.createSafely(event);
      return;
    }
    this.afterCommit.schedule([
      {
        label: `notification for ${event.eventType} ${event.id} of user ${event.userId}`,
        confirm: () => this.isEventCommitted(event.id),
        run: () => this.createSafely(event),
      },
    ]);
  }

  /** Returns whether a row was written; the unique `eventId` dedupes. */
  async createForEvent(event: NotifiableEvent): Promise<boolean> {
    if (!NOTIFIABLE_EVENT_TYPES.has(event.eventType)) {
      return false;
    }
    const data = buildNotificationData(event.metadata);
    const reward = await this.loadReward(event.eventType, data);
    if (reward) {
      data.reward = reward;
    }
    const { count } = await this.prisma.notification.createMany({
      data: [
        {
          userId: event.userId,
          type: event.eventType,
          data,
          eventId: event.id,
        },
      ],
      skipDuplicates: true,
    });
    return count > 0;
  }

  /**
   * The catalog reward of a completed or earned item, so the client can
   * animate the amounts without digging through wallet events. Read from the
   * catalog, the same source the payment reads, because a mission, challenge
   * or quest is paid after its commit and may not be paid yet here. Null for
   * types that pay nothing and for items without xp or points.
   */
  private async loadReward(
    eventType: string,
    data: Prisma.JsonObject,
  ): Promise<{ xp: number; points: number } | null> {
    const id = (key: string): string | null =>
      typeof data[key] === 'string' ? data[key] : null;
    const select = { reward: { select: { xp: true, points: true } } };

    let reward: RewardAmounts | null | undefined = null;
    switch (eventType) {
      case EventType.MISSION_COMPLETED: {
        const missionId = id('missionId');
        reward = missionId
          ? (
              await this.prisma.mission.findUnique({
                where: { id: missionId },
                select,
              })
            )?.reward
          : null;
        break;
      }
      case EventType.CHALLENGE_COMPLETED: {
        const challengeId = id('challengeId');
        reward = challengeId
          ? (
              await this.prisma.challenge.findUnique({
                where: { id: challengeId },
                select,
              })
            )?.reward
          : null;
        break;
      }
      case EventType.QUEST_COMPLETED: {
        const questId = id('questId');
        reward = questId
          ? (
              await this.prisma.quest.findUnique({
                where: { id: questId },
                select,
              })
            )?.reward
          : null;
        break;
      }
      case EventType.BADGE_EARNED: {
        // Same pick as BadgeRulesService.loadReward, which paid it.
        const badgeId = id('badgeId');
        reward = badgeId
          ? await this.prisma.reward.findFirst({
              where: { badgeId },
              select: { xp: true, points: true },
              orderBy: { createdAt: 'asc' },
            })
          : null;
        break;
      }
    }

    const xp = reward?.xp ?? 0;
    const points = reward?.points ?? 0;
    return xp || points ? { xp, points } : null;
  }

  private async createSafely(event: NotifiableEvent): Promise<void> {
    try {
      await this.createForEvent(event);
    } catch (error) {
      userEventEvaluationFailuresTotal.inc({
        stage: 'notifications',
        event_type: event.eventType,
      });
      this.logger.error(
        `Notification write failed for ${event.eventType} and user ${event.userId}`,
        error instanceof Error ? error.stack : error,
      );
    }
  }

  private async isEventCommitted(eventId: string): Promise<boolean> {
    const row = await this.prisma.userEvent.findUnique({
      where: { id: eventId },
      select: { id: true },
    });
    return row !== null;
  }
}
