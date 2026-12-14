import { Injectable } from '@nestjs/common';
import { Prisma, UserEvent } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  buildNotificationData,
  NOTIFIABLE_EVENT_TYPES,
} from '../notification-types';

/**
 * Turns freshly written ledger events into notifications. Called by
 * `UserEventService.record`, the single ledger writer, so every emitter of a
 * notifiable event is covered without knowing about notifications.
 */
@Injectable()
export class NotificationWriterService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Creates the event's notification if its type is notifiable. Returns
   * whether a row was written.
   *
   * `ON CONFLICT DO NOTHING` on the unique `eventId` rather than a caught
   * P2002: inside the caller's transaction a failed INSERT would abort it.
   */
  async createForEvent(
    event: Pick<UserEvent, 'id' | 'userId' | 'eventType' | 'metadata'>,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    if (!NOTIFIABLE_EVENT_TYPES.has(event.eventType)) {
      return false;
    }
    const db = tx ?? this.prisma;
    const { count } = await db.notification.createMany({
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
}
