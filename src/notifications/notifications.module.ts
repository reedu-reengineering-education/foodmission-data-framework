import { Module } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { DatabaseModule } from '../database/database.module';
import { UsersRepository } from '../users/repositories/users.repository';
import { NotificationsController } from './controllers/notifications.controller';
import { NotificationsCoreModule } from './notifications-core.module';
import { NotificationCleanupScheduler } from './services/notification-cleanup.scheduler';
import { NotificationsService } from './services/notifications.service';

/** HTTP API and retention for in-app notifications. */
@Module({
  imports: [DatabaseModule, CommonModule, NotificationsCoreModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    NotificationCleanupScheduler,
    // Resolves the caller's local user for DataBaseAuthGuard.
    UsersRepository,
  ],
})
export class NotificationsModule {}
