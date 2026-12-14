import { Injectable } from '@nestjs/common';
import {
  AnalyticsBatchStatus,
  EngagementAnalyticsBatch,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { buildStatusUpdateFields } from '../common/batch-lifecycle';
import { EngagementFactRow } from './engagement.aggregator';

type Db = Prisma.TransactionClient | PrismaService;

const INSERT_CHUNK = 5000;
/**
 * Serialises publishes. Kept apart from the staging lock so a long-running
 * batch generation does not block publishing.
 */
const PUBLISH_LOCK_KEY = 'analytics:engagement:publish';

@Injectable()
export class EngagementBatchRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createBatch(
    data: {
      periodStart: Date;
      periodEnd: Date;
      asOfWeek: Date;
      recordCount: number;
      metadata?: Prisma.InputJsonValue;
    },
    db: Db = this.prisma,
  ): Promise<EngagementAnalyticsBatch> {
    return db.engagementAnalyticsBatch.create({ data });
  }

  async insertFacts(
    batchId: string,
    rows: EngagementFactRow[],
    db: Db = this.prisma,
  ): Promise<void> {
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      await db.engagementAnalyticsFact.createMany({
        data: rows
          .slice(i, i + INSERT_CHUNK)
          .map((row) => ({ ...row, batchId })),
      });
    }
  }

  /** The batch plus its everyone-together rows, enough to review it. */
  async findBatchById(id: string) {
    return this.prisma.engagementAnalyticsBatch.findUnique({
      where: { id },
      include: {
        facts: {
          where: { breakdownKey: '' },
          orderBy: [{ metric: 'asc' }, { series: 'asc' }, { xIndex: 'asc' }],
        },
      },
    });
  }

  async findBatches(status?: AnalyticsBatchStatus) {
    return this.prisma.engagementAnalyticsBatch.findMany({
      where: status ? { status } : undefined,
      orderBy: { generatedAt: 'desc' },
    });
  }

  /** A batch for this snapshot week that is not rejected, if any. */
  async findActiveBatchForWeek(
    asOfWeek: Date,
    db: Db = this.prisma,
  ): Promise<EngagementAnalyticsBatch | null> {
    return db.engagementAnalyticsBatch.findFirst({
      where: { asOfWeek, status: { not: AnalyticsBatchStatus.REJECTED } },
      orderBy: { generatedAt: 'desc' },
    });
  }

  async findLatestPublished(): Promise<EngagementAnalyticsBatch | null> {
    return this.prisma.engagementAnalyticsBatch.findFirst({
      where: { status: AnalyticsBatchStatus.PUBLISHED },
      orderBy: [{ publishedAt: 'desc' }, { asOfWeek: 'desc' }],
    });
  }

  async findFacts(batchId: string, metrics: string[], breakdownKey: string) {
    return this.prisma.engagementAnalyticsFact.findMany({
      where: { batchId, metric: { in: metrics }, breakdownKey },
      orderBy: [
        { metric: 'asc' },
        { series: 'asc' },
        { xIndex: 'asc' },
        { breakdownValue: 'asc' },
      ],
      select: {
        metric: true,
        x: true,
        xIndex: true,
        series: true,
        breakdownValue: true,
        value: true,
        nUsers: true,
      },
    });
  }

  /** Values present in a batch per breakdown key (for free-text breakdowns). */
  async findBreakdownValues(
    batchId: string,
  ): Promise<Array<{ breakdownKey: string; breakdownValue: string }>> {
    return this.prisma.engagementAnalyticsFact.findMany({
      where: { batchId, breakdownKey: { not: '' } },
      distinct: ['breakdownKey', 'breakdownValue'],
      select: { breakdownKey: true, breakdownValue: true },
      orderBy: [{ breakdownKey: 'asc' }, { breakdownValue: 'asc' }],
    });
  }

  async updateBatchStatus(
    id: string,
    status: AnalyticsBatchStatus,
    userId?: string,
    reason?: string,
  ): Promise<EngagementAnalyticsBatch> {
    return this.prisma.engagementAnalyticsBatch.update({
      where: { id },
      data: {
        status,
        ...buildStatusUpdateFields(
          status,
          AnalyticsBatchStatus.PUBLISHED,
          AnalyticsBatchStatus.REJECTED,
          userId,
          reason,
        ),
      },
    });
  }

  /**
   * Publishes a batch and supersedes every other published one in the same
   * transaction: each batch is a full snapshot, so exactly one is published.
   * An advisory lock serialises concurrent publishes, and the batch must
   * still be APPROVED once the lock is held. Returns null when it is not.
   */
  async publishAndSupersede(
    id: string,
    userId: string,
  ): Promise<EngagementAnalyticsBatch | null> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${PUBLISH_LOCK_KEY}, 0))`;
      const current = await tx.engagementAnalyticsBatch.findUnique({
        where: { id },
        select: { status: true },
      });
      if (current?.status !== AnalyticsBatchStatus.APPROVED) return null;

      await tx.engagementAnalyticsBatch.updateMany({
        where: { id: { not: id }, status: AnalyticsBatchStatus.PUBLISHED },
        data: { status: AnalyticsBatchStatus.SUPERSEDED },
      });
      return tx.engagementAnalyticsBatch.update({
        where: { id },
        data: {
          status: AnalyticsBatchStatus.PUBLISHED,
          ...buildStatusUpdateFields(
            AnalyticsBatchStatus.PUBLISHED,
            AnalyticsBatchStatus.PUBLISHED,
            AnalyticsBatchStatus.REJECTED,
            userId,
          ),
        },
      });
    });
  }

  async deleteBatch(id: string): Promise<void> {
    await this.prisma.engagementAnalyticsBatch.delete({ where: { id } });
  }

  /** Snapshot semantics: any other published batch is replaced. */
  async supersedeBatchesForPeriod(
    _from: Date,
    _to: Date,
    excludeId: string,
  ): Promise<void> {
    await this.prisma.engagementAnalyticsBatch.updateMany({
      where: {
        id: { not: excludeId },
        status: AnalyticsBatchStatus.PUBLISHED,
      },
      data: { status: AnalyticsBatchStatus.SUPERSEDED },
    });
  }

  async findEarliestRegistration(): Promise<Date | null> {
    const first = await this.prisma.user.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    return first?.createdAt ?? null;
  }

  async findDimensions(): Promise<Array<{ code: string; name: string }>> {
    return this.prisma.dimension.findMany({
      orderBy: { sortOrder: 'asc' },
      select: { code: true, name: true },
    });
  }
}
