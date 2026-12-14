import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../database/prisma.service';
import { trackCronJob } from '../../common/metrics/cron-job.metrics';

/** Read notifications are kept this long after being read. */
export const READ_NOTIFICATION_TTL_DAYS = 90;
/** Unread ones are dropped after this long; nobody is coming back for them. */
export const UNREAD_NOTIFICATION_TTL_DAYS = 365;

/**
 * Keeps the table small. Every replica runs it; the deletes are idempotent,
 * so overlapping runs only repeat work.
 */
@Injectable()
export class NotificationCleanupScheduler {
  private readonly logger = new Logger(NotificationCleanupScheduler.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async deleteExpired(now: Date = new Date()): Promise<number> {
    try {
      return await trackCronJob('notification_cleanup', async () => {
        const [read, unread] = await Promise.all([
          this.prisma.notification.deleteMany({
            where: {
              readAt: { lt: daysBefore(now, READ_NOTIFICATION_TTL_DAYS) },
            },
          }),
          this.prisma.notification.deleteMany({
            where: {
              readAt: null,
              createdAt: { lt: daysBefore(now, UNREAD_NOTIFICATION_TTL_DAYS) },
            },
          }),
        ]);
        const count = read.count + unread.count;
        if (count > 0) {
          this.logger.log(`Deleted ${count} expired notifications`);
        }
        return count;
      });
    } catch (error) {
      this.logger.error(
        'Failed to delete expired notifications',
        error instanceof Error ? error.stack : error,
      );
      return 0;
    }
  }
}

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}
