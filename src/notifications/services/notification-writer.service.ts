import { Injectable, Logger } from '@nestjs/common';
import { Prisma, UserEvent } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AfterCommitQueue } from '../../common/after-commit/after-commit.queue';
import { userEventEvaluationFailuresTotal } from '../../events/user-event.metrics';
import {
  buildNotificationData,
  NOTIFIABLE_EVENT_TYPES,
} from '../notification-types';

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
    const { count } = await this.prisma.notification.createMany({
      data: [
        {
          userId: event.userId,
          type: event.eventType,
          data: buildNotificationData(event.metadata),
          eventId: event.id,
        },
      ],
      skipDuplicates: true,
    });
    return count > 0;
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
