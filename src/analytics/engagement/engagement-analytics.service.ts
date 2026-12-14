import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  AnalyticsBatchStatus,
  EngagementAnalyticsBatch,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { BaseAnalyticsService } from '../common/base-analytics.service';
import { getAnalyticsBatch } from '../common/batch-lifecycle';
import { BREAKDOWNS, BreakdownKey, UNKNOWN_BUCKET } from '../shared/breakdowns';
import { EngagementAggregator } from './engagement.aggregator';
import { EngagementBatchRepository } from './engagement-batch.repository';
import {
  ENGAGEMENT_BREAKDOWNS,
  ENGAGEMENT_LABELS,
  ENGAGEMENT_METRIC_IDS,
  ENGAGEMENT_METRICS,
  ENGAGEMENT_MIN_GROUP_SIZE,
  MAX_SNAPSHOT_WEEKS,
} from './engagement.metrics';
import {
  addWeeks,
  toIsoDate,
  UserWeekFactService,
  weekStartOf,
} from './user-week-fact.service';

/** Serialises batch staging across app instances. */
const LOCK_KEY = 'analytics:engagement';
/** Building the facts from the whole ledger plus aggregation can take a while. */
const TX_OPTIONS = { timeout: 15 * 60 * 1000, maxWait: 60 * 1000 };
const MAX_METRICS_PER_REQUEST = 30;

export interface EngagementSeriesRow {
  group: Record<string, string>;
  values: { value: number | null; nUsers: number };
  xIndex: number;
}

@Injectable()
export class EngagementAnalyticsService extends BaseAnalyticsService<EngagementAnalyticsBatch> {
  private readonly logger = new Logger(EngagementAnalyticsService.name);

  constructor(
    protected readonly repository: EngagementBatchRepository,
    private readonly aggregator: EngagementAggregator,
    private readonly weekFacts: UserWeekFactService,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  private async withLock<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_KEY}, 0))`;
      return work(tx);
    }, TX_OPTIONS);
  }

  /**
   * Stages a snapshot of the last ISO week ending on or before `periodEnd`,
   * covering weeks from `periodStart`. The per-user weekly facts are built
   * from the ledger inside the transaction and dropped at commit.
   */
  async generateBatch(periodStart: Date, periodEnd: Date): Promise<string> {
    const { start, asOfWeek } = EngagementAggregator.window(
      periodStart,
      periodEnd,
    );
    if (start > asOfWeek) {
      throw new BadRequestException(
        'The period must contain at least one complete ISO week (Monday to Sunday).',
      );
    }
    // Weeks after the current one have not happened: counting them as
    // complete would report everyone as inactive and dropped out.
    if (weekStartOf(periodEnd) > weekStartOf(new Date())) {
      throw new BadRequestException('periodEnd must not be in a future week.');
    }
    return this.withLock((tx) => this.stage(tx, periodStart, periodEnd));
  }

  private async stage(
    tx: Prisma.TransactionClient,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<string> {
    const { end } = EngagementAggregator.window(periodStart, periodEnd);
    await this.weekFacts.build(end, tx);
    const result = await this.aggregator.aggregate(periodStart, periodEnd, tx);

    const batch = await this.repository.createBatch(
      {
        periodStart: result.periodStart,
        periodEnd: result.periodEnd,
        asOfWeek: result.asOfWeek,
        recordCount: result.facts.length,
        metadata: {
          suppressedGroups: result.suppressedGroups,
          minGroupSize: ENGAGEMENT_MIN_GROUP_SIZE,
          ...Object.fromEntries(
            Object.entries(result.rowsByFamily).map(([family, rows]) => [
              `${family}Rows`,
              rows,
            ]),
          ),
        },
      },
      tx,
    );
    await this.repository.insertFacts(batch.id, result.facts, tx);
    this.logger.log(
      `Staged engagement batch ${batch.id} as of ${toIsoDate(result.asOfWeek)}: ${result.facts.length} rows`,
    );
    return batch.id;
  }

  /**
   * Nightly: stages a snapshot of the last closed week unless one already
   * exists. Like every batch it stays private until an admin approves and
   * publishes it.
   */
  async runDailyAggregation(): Promise<string> {
    const thisWeek = weekStartOf(new Date());
    const asOfWeek = addWeeks(thisWeek, -1);
    const earliest = await this.repository.findEarliestRegistration();
    const periodStart = new Date(
      Math.max(
        weekStartOf(earliest ?? asOfWeek).getTime(),
        addWeeks(asOfWeek, -(MAX_SNAPSHOT_WEEKS - 1)).getTime(),
      ),
    );

    return this.withLock(async (tx) => {
      const existing = await this.repository.findActiveBatchForWeek(
        asOfWeek,
        tx,
      );
      if (existing) {
        this.logger.log(
          `Engagement batch for ${toIsoDate(asOfWeek)} already exists (${existing.id})`,
        );
        return existing.id;
      }
      return this.stage(tx, periodStart, thisWeek);
    });
  }

  /** Publishing supersedes the previously published snapshot. */
  async publishBatch(
    batchId: string,
    adminUserId: string,
  ): Promise<EngagementAnalyticsBatch> {
    const batch = await getAnalyticsBatch(this.repository, batchId);
    if (batch.status !== AnalyticsBatchStatus.APPROVED) {
      throw new BadRequestException(
        `Batch is ${batch.status}, can only publish APPROVED batches`,
      );
    }
    const published = await this.repository.publishAndSupersede(
      batchId,
      adminUserId,
    );
    if (!published) {
      throw new BadRequestException(
        'Batch is no longer APPROVED, it may have been published concurrently',
      );
    }
    return published;
  }

  // ============================================================
  // Public data (latest published batch only)
  // ============================================================

  parseBreakdown(breakdown?: string): BreakdownKey | '' {
    if (!breakdown) return '';
    if (!(ENGAGEMENT_BREAKDOWNS as readonly string[]).includes(breakdown)) {
      throw new BadRequestException(
        `Invalid breakdown "${breakdown}". Must be one of: ${ENGAGEMENT_BREAKDOWNS.join(', ')}.`,
      );
    }
    return breakdown as BreakdownKey;
  }

  parseMetrics(metric?: string): string[] {
    const metrics = [
      ...new Set(
        (metric ?? '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ];
    if (metrics.length === 0) {
      throw new BadRequestException('metric is required');
    }
    if (metrics.length > MAX_METRICS_PER_REQUEST) {
      throw new BadRequestException(
        `At most ${MAX_METRICS_PER_REQUEST} metrics per request`,
      );
    }
    const unknown = metrics.filter((id) => !ENGAGEMENT_METRIC_IDS.has(id));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown metric: ${unknown.join(', ')}`);
    }
    return metrics;
  }

  private batchMeta(batch: EngagementAnalyticsBatch | null) {
    return batch
      ? {
          id: batch.id,
          asOfWeek: toIsoDate(batch.asOfWeek),
          periodStart: toIsoDate(batch.periodStart),
          periodEnd: toIsoDate(batch.periodEnd),
          publishedAt: batch.publishedAt?.toISOString() ?? null,
          suppressedGroups:
            (batch.metadata as { suppressedGroups?: number } | null)
              ?.suppressedGroups ?? 0,
        }
      : null;
  }

  async getPublicSeries(metric?: string, breakdown?: string) {
    const metrics = this.parseMetrics(metric);
    const breakdownKey = this.parseBreakdown(breakdown);
    const batch = await this.repository.findLatestPublished();
    const facts = batch
      ? await this.repository.findFacts(batch.id, metrics, breakdownKey)
      : [];

    const rows: EngagementSeriesRow[] = facts.map((fact) => ({
      group: {
        metric: fact.metric,
        x: fact.x,
        series: fact.series,
        ...(breakdownKey ? { [breakdownKey]: fact.breakdownValue } : {}),
      },
      values: { value: fact.value, nUsers: fact.nUsers },
      xIndex: fact.xIndex,
    }));

    return {
      meta: {
        metrics,
        breakdown: breakdownKey || null,
        minGroupSize: ENGAGEMENT_MIN_GROUP_SIZE,
        batch: this.batchMeta(batch),
      },
      rows,
    };
  }

  async getPublicCatalog() {
    const batch = await this.repository.findLatestPublished();
    const [present, dimensions] = await Promise.all([
      batch
        ? this.repository.findBreakdownValues(batch.id)
        : Promise.resolve(
            [] as Array<{ breakdownKey: string; breakdownValue: string }>,
          ),
      this.repository.findDimensions(),
    ]);

    const breakdowns = ENGAGEMENT_BREAKDOWNS.map((key) => {
      const definition = BREAKDOWNS[key];
      const inBatch = present
        .filter((row) => row.breakdownKey === key)
        .map((row) => row.breakdownValue);
      // Enum-like keys keep their order; free text lists what the batch has.
      const values = definition.values
        ? definition.values.filter((value) => inBatch.includes(value.value))
        : inBatch.map((value) => ({
            value,
            label: value === UNKNOWN_BUCKET ? 'Unknown' : value,
          }));
      return { key, label: definition.label, values };
    });

    return {
      batch: this.batchMeta(batch),
      minGroupSize: ENGAGEMENT_MIN_GROUP_SIZE,
      metrics: ENGAGEMENT_METRICS,
      breakdowns,
      dimensions,
      labels: {
        ...ENGAGEMENT_LABELS,
        dimension: Object.fromEntries(dimensions.map((d) => [d.code, d.name])),
      },
    };
  }
}
