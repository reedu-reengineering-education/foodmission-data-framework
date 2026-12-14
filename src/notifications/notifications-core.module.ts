import { Module } from '@nestjs/common';
import { AfterCommitModule } from '../common/after-commit/after-commit.module';
import { DatabaseModule } from '../database/database.module';
import { NotificationWriterService } from './services/notification-writer.service';

/**
 * Writer only, no HTTP: imported by EventsModule, which must stay lean enough
 * for Auth/Gamification and the e2e apps to import.
 */
@Module({
  imports: [DatabaseModule, AfterCommitModule],
  providers: [NotificationWriterService],
  exports: [NotificationWriterService],
})
export class NotificationsCoreModule {}
