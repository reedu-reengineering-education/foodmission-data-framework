import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { EngagementAnalyticsBatch } from '@prisma/client';
import { BaseAnalyticsAdminController } from '../common/base-analytics-admin.controller';
import { AdminOnly } from '../insights/admin-insight.decorator';
import { EngagementAnalyticsService } from './engagement-analytics.service';
import {
  ENGAGEMENT_BREAKDOWNS,
  ENGAGEMENT_MIN_GROUP_SIZE,
} from './engagement.metrics';

/**
 * Engagement vs. content analytics, admin only. The inherited batch routes
 * generate and review snapshot batches; `catalog` and `series` read only the
 * latest published one.
 */
@ApiTags('analytics-engagement')
@Controller('analytics/engagement')
export class EngagementAnalyticsController extends BaseAnalyticsAdminController<EngagementAnalyticsBatch> {
  constructor(protected readonly analyticsService: EngagementAnalyticsService) {
    super();
  }

  @Get('catalog')
  @AdminOnly()
  @ApiOperation({
    summary:
      'Engagement metrics, breakdowns and the published snapshot (admin only)',
    description:
      'Describes every metric (title, unit, x-axis, series), the breakdowns with the values present in the latest published batch, and labels for series codes. `batch` is null until a batch is published.',
  })
  @ApiResponse({ status: 200, description: 'Catalog' })
  getCatalog() {
    return this.analyticsService.getPublicCatalog();
  }

  @Get('series')
  @AdminOnly()
  @ApiOperation({
    summary:
      'Engagement metric values from the latest published batch (admin only)',
    description:
      `Long-format rows { group: { metric, x, series, <breakdown> }, values: { value, nUsers }, xIndex }. ` +
      `Every row represents at least ${ENGAGEMENT_MIN_GROUP_SIZE} users; smaller groups (and the groups needed to hide them) are not published. ` +
      'Associations are correlational: users choose how much content they consume.',
  })
  @ApiQuery({
    name: 'metric',
    required: true,
    description: 'One or more metric ids, comma-separated',
    example: 'activeUsers,activeRate',
  })
  @ApiQuery({
    name: 'breakdown',
    required: false,
    enum: ENGAGEMENT_BREAKDOWNS,
    description: 'Split by one user property; omit for everyone together',
  })
  @ApiResponse({ status: 200, description: 'Metric rows' })
  getSeries(
    @Query('metric') metric?: string,
    @Query('breakdown') breakdown?: string,
  ) {
    return this.analyticsService.getPublicSeries(metric, breakdown);
  }
}
