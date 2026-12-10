import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AnalyticsController } from './analytics.controller';
import { MealLogAnalyticsController } from './meal-log/controllers/meal-log-analytics.controller';
import { MealLogAnalyticsService } from './meal-log/services/meal-log-analytics.service';
import { MealLogAnalyticsAggregator } from './meal-log/services/meal-log-analytics-aggregator.service';
import { MealLogAnalyticsRepository } from './meal-log/repositories/meal-log-analytics.repository';
import { ShoppingListAnalyticsController } from './shopping-list/controllers/shopping-list-analytics.controller';
import { ShoppingListAnalyticsService } from './shopping-list/services/shopping-list-analytics.service';
import { ShoppingListAnalyticsAggregator } from './shopping-list/services/shopping-list-analytics-aggregator.service';
import { ShoppingListAnalyticsRepository } from './shopping-list/repositories/shopping-list-analytics.repository';
import { AdminUsageController } from './insights/usage/admin-usage.controller';
import { AdminLearningController } from './insights/learning/admin-learning.controller';
import {
  AnalyticsCatalogController,
  AnalyticsCatalogService,
} from './insights/catalog.controller';
import { InsightRunner } from './shared/insight-runner.service';
import { UsersRepository } from '../users/repositories/users.repository';
import { AnalyticsBatchCoordinator } from './analytics-batch-coordinator.service';
import { EngagementAnalyticsController } from './engagement/engagement-analytics.controller';
import { EngagementAnalyticsService } from './engagement/engagement-analytics.service';
import { EngagementAggregator } from './engagement/engagement.aggregator';
import { EngagementBatchRepository } from './engagement/engagement-batch.repository';
import { UserWeekFactService } from './engagement/user-week-fact.service';

@Module({
  imports: [ScheduleModule.forRoot()],
  controllers: [
    AnalyticsController,
    MealLogAnalyticsController,
    ShoppingListAnalyticsController,
    AdminUsageController,
    AdminLearningController,
    AnalyticsCatalogController,
    EngagementAnalyticsController,
  ],
  providers: [
    MealLogAnalyticsService,
    MealLogAnalyticsAggregator,
    MealLogAnalyticsRepository,
    ShoppingListAnalyticsService,
    ShoppingListAnalyticsAggregator,
    ShoppingListAnalyticsRepository,
    InsightRunner,
    AnalyticsCatalogService,
    UsersRepository,
    AnalyticsBatchCoordinator,
    EngagementAnalyticsService,
    EngagementAggregator,
    EngagementBatchRepository,
    UserWeekFactService,
  ],
  exports: [MealLogAnalyticsService, ShoppingListAnalyticsService],
})
export class AnalyticsModule {}
