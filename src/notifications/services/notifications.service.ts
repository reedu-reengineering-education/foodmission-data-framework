import { Injectable, NotFoundException } from '@nestjs/common';
import { Notification, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  ListNotificationsQueryDto,
  NotificationDto,
  NotificationListResponseDto,
  NotificationSummaryDto,
} from '../dto/notification.dto';

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The polling target: one count and one index lookup. Read state lives in
   * the database, so every replica and every device of the user agree.
   */
  async getSummary(userId: string): Promise<NotificationSummaryDto> {
    const [unreadCount, latest] = await Promise.all([
      this.prisma.notification.count({ where: { userId, readAt: null } }),
      this.prisma.notification.findFirst({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    ]);
    return { unreadCount, latestCreatedAt: latest?.createdAt ?? null };
  }

  async list(
    userId: string,
    query: ListNotificationsQueryDto,
  ): Promise<NotificationListResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.NotificationWhereInput = {
      userId,
      ...(query.unreadOnly ? { readAt: null } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        // id breaks ties between rows written in the same transaction.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.notification.count({ where }),
    ]);
    return {
      data: rows.map(toDto),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Idempotent: an already-read notification keeps its first `readAt`.
   * Another user's notification is reported as missing, not forbidden.
   */
  async markRead(userId: string, id: string): Promise<NotificationSummaryDto> {
    const { count } = await this.prisma.notification.updateMany({
      where: { id, userId, readAt: null },
      data: { readAt: new Date() },
    });
    if (count === 0) {
      const exists = await this.prisma.notification.findFirst({
        where: { id, userId },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException(`Notification "${id}" not found`);
      }
    }
    return this.getSummary(userId);
  }

  async markAllRead(
    userId: string,
    upTo?: string,
  ): Promise<NotificationSummaryDto> {
    await this.prisma.notification.updateMany({
      where: {
        userId,
        readAt: null,
        ...(upTo ? { createdAt: { lte: new Date(upTo) } } : {}),
      },
      data: { readAt: new Date() },
    });
    return this.getSummary(userId);
  }
}

function toDto(row: Notification): NotificationDto {
  return {
    id: row.id,
    type: row.type,
    data: (row.data ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt,
    readAt: row.readAt,
  };
}
