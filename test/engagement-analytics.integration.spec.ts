/**
 * Engagement analytics integration tests: builds the user_week_facts temp table from a small
 * event fixture, stages snapshot batches through the real SQL and checks the
 * published values, k = 5 suppression and supersede-on-publish.
 *
 * Uses TEST_DATABASE_URL (never the dev DB; test/setup.ts loads it from
 * .env.test). Skipped when unset. Fixture rows are prefixed with ETEST and
 * live in January–February 2025, so data other tests create "now" falls
 * outside the snapshot window. Assertions use breakdown=country rows:
 * - XE: 12 users. Users 0–5 are active every week and complete a quest in
 *   week 2 (2025-01-20), then log 2 food-waste actions per week; users 6–11
 *   are active in weeks 0–1 only.
 * - XF: 2 users active in week 0 (below k, suppressed).
 * - XG: 5 users active in week 0; the smallest visible country, so it
 *   absorbs the complementary suppression of XF.
 */

import { AnalyticsBatchStatus, PrismaClient } from '@prisma/client';
import { execSync } from 'child_process';
import { PrismaService } from '../src/database/prisma.service';
import { EngagementAggregator } from '../src/analytics/engagement/engagement.aggregator';
import { EngagementBatchRepository } from '../src/analytics/engagement/engagement-batch.repository';
import { EngagementAnalyticsService } from '../src/analytics/engagement/engagement-analytics.service';
import { UserWeekFactService } from '../src/analytics/engagement/user-week-fact.service';

const testDbUrl = process.env.TEST_DATABASE_URL;
const describeWithDb = testDbUrl ? describe : describe.skip;

const P = 'ETEST';
const WEEK0 = new Date('2025-01-06T00:00:00Z'); // Monday
const PERIOD_END = new Date('2025-03-03T00:00:00Z'); // snapshot week = 2025-02-24
const DAY = 24 * 60 * 60 * 1000;

const at = (week: number, day = 1, hour = 10) =>
  new Date(WEEK0.getTime() + (week * 7 + day) * DAY + hour * 60 * 60 * 1000);

async function cleanup(prisma: PrismaClient, batchIds: string[]) {
  await prisma.engagementAnalyticsBatch.deleteMany({
    where: { id: { in: batchIds } },
  });
  // Cascades to events.
  await prisma.user.deleteMany({ where: { keycloakId: { startsWith: P } } });
  await prisma.dimension.deleteMany({ where: { code: { startsWith: P } } });
}

describeWithDb('Engagement analytics (integration)', () => {
  let prisma: PrismaClient;
  let service: EngagementAnalyticsService;
  const weekFacts = new UserWeekFactService();
  const batchIds: string[] = [];

  type Series = Awaited<
    ReturnType<EngagementAnalyticsService['getPublicSeries']>
  >;
  const row = (
    response: Series,
    group: Record<string, string>,
  ): Series['rows'][number] | undefined =>
    response.rows.find((r) =>
      Object.entries(group).every(([key, value]) => r.group[key] === value),
    );

  beforeAll(async () => {
    if (!testDbUrl || !/test/i.test(testDbUrl)) {
      throw new Error(`Refusing to run against a non-test DB: ${testDbUrl}`);
    }
    execSync('npx prisma migrate deploy', {
      env: { ...process.env, DATABASE_URL: testDbUrl },
      stdio: 'pipe',
    });
    prisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });
    const db = prisma as unknown as PrismaService;
    service = new EngagementAnalyticsService(
      new EngagementBatchRepository(db),
      new EngagementAggregator(db),
      weekFacts,
      db,
    );
    await cleanup(prisma, []);

    const dimension = await prisma.dimension.create({
      data: { code: `${P}_DIM`, name: 'Etest dimension', sortOrder: 99 },
    });
    const quest = await prisma.quest.create({
      data: {
        code: `${P}_QUEST`,
        dimensionId: dimension.id,
        level: 'BEGINNER',
      },
    });

    const makeUsers = (country: string, count: number, offset: number) =>
      Promise.all(
        Array.from({ length: count }, (_, i) =>
          prisma.user.create({
            data: {
              keycloakId: `${P}-${offset + i}`,
              email: `${P.toLowerCase()}-${offset + i}@example.com`,
              country,
              createdAt: at(0, 0, 8),
            },
          }),
        ),
      );
    const xe = await makeUsers('XE', 12, 0);
    const xf = await makeUsers('XF', 2, 100);
    const xg = await makeUsers('XG', 5, 200);

    const events: Array<{
      userId: string;
      eventType: string;
      source: string;
      metadata?: object;
      createdAt: Date;
    }> = [];
    const session = (userId: string, week: number) =>
      events.push({
        userId,
        eventType: 'APP_SESSION_OPENED',
        source: 'app',
        metadata: { sessionId: `${userId}-${week}` },
        createdAt: at(week),
      });

    xe.forEach((user, i) => {
      const weeks = i < 6 ? 8 : 2;
      for (let week = 0; week < weeks; week++) session(user.id, week);
      if (i < 6) {
        events.push({
          userId: user.id,
          eventType: 'QUEST_COMPLETED',
          source: 'quest',
          metadata: { questId: quest.id, source: 'QUEST_PROGRESS' },
          createdAt: at(2, 2),
        });
        for (let week = 2; week < 8; week++) {
          for (let n = 0; n < 2; n++) {
            events.push({
              userId: user.id,
              eventType: 'FOOD_WASTE_LOGGED',
              source: 'food_waste',
              createdAt: at(week, 3, 12 + n),
            });
          }
        }
      }
    });
    [...xf, ...xg].forEach((user) => session(user.id, 0));
    // Derived and seed events never count as activity.
    events.push(
      {
        userId: xe[11].id,
        eventType: 'WALLET_XP_AWARDED',
        source: 'wallet',
        createdAt: at(5),
      },
      {
        userId: xe[11].id,
        eventType: 'APP_SESSION_OPENED',
        source: 'seed',
        createdAt: at(5),
      },
    );
    await prisma.userEvent.createMany({ data: events });
  }, 120000);

  afterAll(async () => {
    if (prisma) {
      await cleanup(prisma, batchIds);
      await prisma.$disconnect();
    }
  });

  it('stages, approves and publishes a snapshot; a newer publish supersedes it', async () => {
    const first = await service.generateBatch(WEEK0, PERIOD_END);
    batchIds.push(first);
    const staged = await service.getBatch(first);
    expect(staged.status).toBe(AnalyticsBatchStatus.STAGING);
    expect(staged.asOfWeek.toISOString().slice(0, 10)).toBe('2025-02-24');
    expect(staged.periodStart.toISOString().slice(0, 10)).toBe('2025-01-06');
    expect(staged.periodEnd.toISOString().slice(0, 10)).toBe('2025-03-03');

    // Staged data is not public.
    await service.approveBatch(first, 'admin');
    await service.publishBatch(first, 'admin');

    const second = await service.generateBatch(WEEK0, PERIOD_END);
    batchIds.push(second);
    await service.approveBatch(second, 'admin');
    await service.publishBatch(second, 'admin');

    expect((await service.getBatch(first)).status).toBe(
      AnalyticsBatchStatus.SUPERSEDED,
    );
    const published = await service.getPublicSeries('activeUsers', 'country');
    expect(published.meta.batch?.id).toBe(second);
  }, 300000);

  it('builds user_week_facts from the ledger, only inside the transaction', async () => {
    const [user0, user11] = await Promise.all(
      [`${P}-0`, `${P}-11`].map((keycloakId) =>
        prisma.user.findUniqueOrThrow({ where: { keycloakId } }),
      ),
    );
    type FactRow = Record<string, unknown>;
    const [week2, derivedOnly] = await prisma.$transaction(async (tx) => {
      await weekFacts.build(PERIOD_END, tx);
      const fact = (userId: string, weekStart: string) =>
        tx.$queryRaw<FactRow[]>`
          SELECT * FROM user_week_facts
          WHERE "userId" = ${userId} AND "weekStart" = ${weekStart}::date`;
      return Promise.all([
        fact(user0.id, '2025-01-20'),
        fact(user11.id, '2025-02-10'), // week 5
      ]);
    });

    expect(week2[0]).toMatchObject({
      // Session Tuesday, quest Wednesday, food waste Thursday.
      activeDays: 3,
      sessions: 1,
      questsCompleted: 1,
      foodWasteActions: 2,
      contentByDimension: { [`${P}_DIM`]: 1 },
    });
    // Only a wallet and a seed event that week: a row, but not active.
    expect(derivedOnly[0]).toMatchObject({ activeDays: 0, clientEvents: 0 });

    // Dropped at commit: nothing per user is stored.
    const [{ exists }] = await prisma.$queryRaw<[{ exists: boolean }]>`
      SELECT to_regclass('pg_temp.user_week_facts') IS NOT NULL AS "exists"`;
    expect(exists).toBe(false);
  });

  it('publishes weekly engagement and suppresses small groups', async () => {
    const res = await service.getPublicSeries(
      'activeUsers,activeRate,newUsers',
      'country',
    );
    // Week 0: everyone is active.
    expect(
      row(res, { metric: 'activeUsers', x: '2025-01-06', country: 'XE' })
        ?.values,
    ).toEqual({ value: 12, nUsers: 12 });
    // Week 2: only users 0–5.
    expect(
      row(res, { metric: 'activeRate', x: '2025-01-20', country: 'XE' })
        ?.values,
    ).toEqual({ value: 0.5, nUsers: 12 });
    // XF has 2 users; XG is hidden with it so XF cannot be derived.
    expect(
      row(res, { metric: 'activeRate', x: '2025-01-06', country: 'XF' }),
    ).toBeUndefined();
    expect(
      row(res, { metric: 'activeRate', x: '2025-01-06', country: 'XG' }),
    ).toBeUndefined();
    expect(res.rows.every((r) => r.values.nUsers >= 5)).toBe(true);
  });

  it('publishes retention by signup cohort', async () => {
    const res = await service.getPublicSeries('retention', 'country');
    expect(
      row(res, { x: '2', series: '2025-01', country: 'XE' })?.values,
    ).toEqual({ value: 0.5, nUsers: 12 });
    expect(
      row(res, { x: '1', series: '2025-01', country: 'XE' })?.values,
    ).toEqual({ value: 1, nUsers: 12 });
  });

  it('publishes completions and behaviour per active user', async () => {
    const res = await service.getPublicSeries(
      'completions,completionsByDimension,behaviour.foodWasteActions',
      'country',
    );
    expect(
      row(res, {
        metric: 'completions',
        x: '2025-01-20',
        series: 'quest',
        country: 'XE',
      })?.values,
    ).toEqual({ value: 6, nUsers: 6 });
    expect(
      row(res, {
        metric: 'completionsByDimension',
        x: '2025-01-20',
        series: `${P}_DIM`,
        country: 'XE',
      })?.values,
    ).toEqual({ value: 6, nUsers: 6 });
    expect(
      row(res, {
        metric: 'behaviour.foodWasteActions',
        x: '2025-01-27',
        country: 'XE',
      })?.values,
    ).toEqual({ value: 2, nUsers: 6 });
  });

  it('publishes dose-response by quests + missions completed before the week', async () => {
    const res = await service.getPublicSeries('dose.activeRate', 'country');
    expect(
      row(res, { x: '2025-01-27', series: '1', country: 'XE' })?.values,
    ).toEqual({ value: 1, nUsers: 6 });
    expect(
      row(res, { x: '2025-01-27', series: '0', country: 'XE' })?.values,
    ).toEqual({ value: 0, nUsers: 6 });
  });

  it('aligns the event study on the first quest completion', async () => {
    const res = await service.getPublicSeries(
      'event.activeRate,event.foodWasteActions',
      'country',
    );
    const at = (metric: string, x: string) =>
      row(res, { metric, x, series: 'quest', country: 'XE' })?.values;
    expect(at('event.activeRate', '0')).toEqual({ value: 1, nUsers: 6 });
    expect(at('event.foodWasteActions', '-1')).toEqual({ value: 0, nUsers: 6 });
    expect(at('event.foodWasteActions', '1')).toEqual({ value: 2, nUsers: 6 });
    // Registered in week 0, so nothing before offset -2.
    expect(at('event.activeRate', '-3')).toBeUndefined();
  });

  // Snapshot week 7; drop-outs are decided up to week 5 (2 weeks before).
  // XE users 6–11 were last active in week 1, users 0–5 are still active.
  it('publishes drop-out with the 2-week rule', async () => {
    const res = await service.getPublicSeries(
      'dropout.weekly,dropout.rate,dropout.survival,dropout.lifetime,dropout.neverStarted,dropout.returned,dropout.lastWeek',
      'country',
    );
    const xe = (metric: string, x: string, series = '') =>
      row(res, { metric, x, series, country: 'XE' })?.values;

    expect(xe('dropout.weekly', '2025-01-13')).toEqual({ value: 6, nUsers: 6 });
    expect(xe('dropout.rate', '2025-01-13')).toEqual({
      value: 0.5,
      nUsers: 12,
    });
    // Undecided weeks are not published.
    expect(xe('dropout.rate', '2025-02-17')).toBeUndefined();

    expect(xe('dropout.survival', '0')).toEqual({ value: 1, nUsers: 12 });
    expect(xe('dropout.survival', '2')).toEqual({ value: 0.5, nUsers: 12 });
    expect(xe('dropout.survival', '6')).toEqual({ value: 0.5, nUsers: 12 });
    expect(xe('dropout.survival', '7')).toBeUndefined();

    // Only users 6–11 dropped out, all after week 1.
    expect(xe('dropout.lifetime', '1')).toEqual({ value: 1, nUsers: 6 });
    expect(xe('dropout.neverStarted', '2025-01-06')).toEqual({
      value: 0,
      nUsers: 12,
    });
    // Lapsed (2+ inactive weeks) from week 4 on, and never back.
    expect(xe('dropout.returned', '2025-01-27')).toBeUndefined();
    expect(xe('dropout.returned', '2025-02-03')).toEqual({
      value: 0,
      nUsers: 6,
    });

    // Last weeks: no content. Other decided active weeks: 6 quests in 42.
    expect(xe('dropout.lastWeek', 'content', 'dropped')).toEqual({
      value: 0,
      nUsers: 6,
    });
    expect(xe('dropout.lastWeek', 'content', 'retained')).toEqual({
      value: 0.1429,
      nUsers: 12,
    });
  });

  // All XE users registered in week 0; users 0–5 complete a quest in week 2.
  it('publishes everything by week since registration', async () => {
    const res = await service.getPublicSeries(
      'life.activeRate,life.sessions,life.activated,life.cumulativeContent,life.content,life.dropoutRisk,life.foodWasteActions',
      'country',
    );
    const xe = (metric: string, x: string, series = '') =>
      row(res, { metric, x, series, country: 'XE' })?.values;

    expect(xe('life.activeRate', '0')).toEqual({ value: 1, nUsers: 12 });
    expect(xe('life.activeRate', '2')).toEqual({ value: 0.5, nUsers: 12 });
    expect(xe('life.sessions', '0')).toEqual({ value: 1, nUsers: 12 });
    expect(xe('life.activated', '1')).toEqual({ value: 0, nUsers: 12 });
    expect(xe('life.activated', '2')).toEqual({ value: 0.5, nUsers: 12 });
    expect(xe('life.cumulativeContent', '3')).toEqual({
      value: 0.5,
      nUsers: 12,
    });
    expect(xe('life.content', '2', 'quest')).toEqual({
      value: 0.5,
      nUsers: 12,
    });
    // Week 1 is the last active week of users 6–11; decided up to week 5.
    expect(xe('life.dropoutRisk', '1')).toEqual({ value: 0.5, nUsers: 12 });
    expect(xe('life.dropoutRisk', '2')).toEqual({ value: 0, nUsers: 6 });
    expect(xe('life.dropoutRisk', '6')).toBeUndefined();
    expect(xe('life.foodWasteActions', '2')).toEqual({ value: 2, nUsers: 6 });
  });

  it('describes the published batch in the catalog', async () => {
    const catalog = await service.getPublicCatalog();
    expect(catalog.batch?.asOfWeek).toBe('2025-02-24');
    expect(catalog.minGroupSize).toBe(5);
    const country = catalog.breakdowns.find((b) => b.key === 'country');
    expect(country?.values.map((v) => v.value)).toContain('XE');
    expect(country?.values.map((v) => v.value)).not.toContain('XF');
    expect(catalog.breakdowns.map((b) => b.key)).not.toContain('region');
  });

  it('rejects unknown metrics and breakdowns', async () => {
    await expect(service.getPublicSeries('nope')).rejects.toThrow(
      'Unknown metric',
    );
    await expect(
      service.getPublicSeries('activeUsers', 'region'),
    ).rejects.toThrow('Invalid breakdown');
  });
});
