import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventType } from '../../events/event-types';
import { CLIENT_EVENT_SQL } from '../shared/sql';

type Db = Pick<Prisma.TransactionClient, '$executeRaw' | '$executeRawUnsafe'>;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Monday 00:00 UTC of the ISO week containing `date`. */
export function weekStartOf(date: Date): Date {
  const day = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const offset = (day.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(day.getTime() - offset * MS_PER_DAY);
}

export function addWeeks(date: Date, weeks: number): Date {
  return new Date(date.getTime() + weeks * 7 * MS_PER_DAY);
}

export function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Per-user weekly facts, one row per user and ISO week (Monday, UTC) with any
 * event; weeks without activity have no row. The aggregator reads them as
 * `user_week_facts`.
 */
const CREATE_TEMP_TABLE = `
  CREATE TEMP TABLE user_week_facts (
    "userId" TEXT NOT NULL,
    "weekStart" DATE NOT NULL,
    "activeDays" INTEGER NOT NULL,
    "sessions" INTEGER NOT NULL,
    "clientEvents" INTEGER NOT NULL,
    "questsCompleted" INTEGER NOT NULL,
    "missionsCompletedRule" INTEGER NOT NULL,
    "missionsCompletedSelf" INTEGER NOT NULL,
    "missionsFailed" INTEGER NOT NULL,
    "challengesCompleted" INTEGER NOT NULL,
    "quizzesAnswered" INTEGER NOT NULL,
    "quizzesCorrect" INTEGER NOT NULL,
    "factsRead" INTEGER NOT NULL,
    "contentByDimension" JSONB NOT NULL,
    "mealLogs" INTEGER NOT NULL,
    "meatFreeMeals" INTEGER NOT NULL,
    "foodWasteActions" INTEGER NOT NULL,
    "swaps" INTEGER NOT NULL,
    "shoppingLists" INTEGER NOT NULL,
    "nutritionActions" INTEGER NOT NULL,
    "packagingActions" INTEGER NOT NULL,
    "processingActions" INTEGER NOT NULL,
    PRIMARY KEY ("userId", "weekStart")
  ) ON COMMIT DROP`;

/**
 * Builds `user_week_facts` from the event ledger as a temporary table that
 * lives only inside the batch-generation transaction: per-user data is never
 * stored, and every batch is computed from the ledger as it is.
 *
 * Every count comes from `user_events` (seed events excluded):
 * - engagement: client-originated events only (`CLIENT_EVENT_SQL`);
 * - content: *_COMPLETED, QUIZ_ANSWERED and LEARNING_FACT_READ, which are
 *   recorded once per user and item; dimensions come from the catalog;
 * - behaviour: client-originated behavioural events.
 */
@Injectable()
export class UserWeekFactService {
  private readonly logger = new Logger(UserWeekFactService.name);

  /**
   * Creates the temp table with every week before `to` (rounded to an ISO
   * week start). All history is needed: the aggregator counts content
   * completed before its window. `db` must be a transaction client, so the
   * table and the queries reading it share one connection.
   */
  async build(to: Date, db: Db): Promise<number> {
    const end = toIsoDate(weekStartOf(to));
    await db.$executeRawUnsafe('DROP TABLE IF EXISTS pg_temp.user_week_facts');
    await db.$executeRawUnsafe(CREATE_TEMP_TABLE);
    const count = await db.$executeRaw(this.insertSql(end));
    // Temp tables are never auto-analysed; the aggregator joins it a lot.
    await db.$executeRawUnsafe('ANALYZE user_week_facts');
    this.logger.log(`user_week_facts: ${count} rows before ${end}`);
    return count;
  }

  private insertSql(end: string): Prisma.Sql {
    const type = (value: string) => Prisma.sql`ev."eventType" = ${value}`;
    const prefix = (value: string) =>
      Prisma.sql`ev."eventType" LIKE ${`${value}%`}`;

    return Prisma.sql`
      WITH ev AS (
        SELECT
          e."userId",
          date_trunc('week', e."createdAt")::date AS "weekStart",
          e."createdAt",
          e."eventType",
          e."metadata",
          ${CLIENT_EVENT_SQL} AS "isClient"
        FROM user_events e
        WHERE e."createdAt" < ${end}::date
          AND e."source" <> 'seed'
      ),
      content AS (
        SELECT ev."userId", ev."weekStart", d."code" AS "dimension"
        FROM ev
        JOIN quests c ON c."id" = ev."metadata"->>'questId'
        JOIN dimensions d ON d."id" = c."dimensionId"
        WHERE ${type(EventType.QUEST_COMPLETED)}
        UNION ALL
        SELECT ev."userId", ev."weekStart", d."code"
        FROM ev
        JOIN missions c ON c."id" = ev."metadata"->>'missionId'
        JOIN dimensions d ON d."id" = c."dimensionId"
        WHERE ${type(EventType.MISSION_COMPLETED)}
        UNION ALL
        SELECT ev."userId", ev."weekStart", d."code"
        FROM ev
        JOIN challenges c ON c."id" = ev."metadata"->>'challengeId'
        JOIN dimensions d ON d."id" = c."dimensionId"
        WHERE ${type(EventType.CHALLENGE_COMPLETED)}
        UNION ALL
        SELECT ev."userId", ev."weekStart", d."code"
        FROM ev
        JOIN quizzes c ON c."id" = ev."metadata"->>'quizId'
        JOIN topics t ON t."id" = c."topicId"
        JOIN dimensions d ON d."id" = t."dimensionId"
        WHERE ${type(EventType.QUIZ_ANSWERED)}
        UNION ALL
        SELECT ev."userId", ev."weekStart", d."code"
        FROM ev
        JOIN food_facts c ON c."id" = ev."metadata"->>'foodFactId'
        JOIN topics t ON t."id" = c."topicId"
        JOIN dimensions d ON d."id" = t."dimensionId"
        WHERE ${type(EventType.LEARNING_FACT_READ)}
      ),
      content_dim AS (
        SELECT "userId", "weekStart", jsonb_object_agg("dimension", "n") AS "contentByDimension"
        FROM (
          SELECT "userId", "weekStart", "dimension", COUNT(*)::int AS "n"
          FROM content
          GROUP BY 1, 2, 3
        ) per_dimension
        GROUP BY 1, 2
      ),
      agg AS (
        SELECT
          ev."userId",
          ev."weekStart",
          COUNT(DISTINCT ev."createdAt"::date) FILTER (WHERE ev."isClient")::int AS "activeDays",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${type(EventType.APP_SESSION_OPENED)})::int AS "sessions",
          COUNT(*) FILTER (WHERE ev."isClient")::int AS "clientEvents",
          COUNT(*) FILTER (WHERE ${type(EventType.QUEST_COMPLETED)})::int AS "questsCompleted",
          COUNT(*) FILTER (WHERE ${type(EventType.MISSION_COMPLETED)} AND ev."metadata"->>'source' = 'RULE_ENGINE')::int AS "missionsCompletedRule",
          COUNT(*) FILTER (WHERE ${type(EventType.MISSION_COMPLETED)} AND COALESCE(ev."metadata"->>'source', '') <> 'RULE_ENGINE')::int AS "missionsCompletedSelf",
          COUNT(*) FILTER (WHERE ${type(EventType.MISSION_FAILED)})::int AS "missionsFailed",
          COUNT(*) FILTER (WHERE ${type(EventType.CHALLENGE_COMPLETED)})::int AS "challengesCompleted",
          COUNT(*) FILTER (WHERE ${type(EventType.QUIZ_ANSWERED)})::int AS "quizzesAnswered",
          COUNT(*) FILTER (WHERE ${type(EventType.QUIZ_ANSWERED)} AND ev."metadata"->>'isCorrect' = 'true')::int AS "quizzesCorrect",
          COUNT(*) FILTER (WHERE ${type(EventType.LEARNING_FACT_READ)})::int AS "factsRead",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${type(EventType.MEAL_LOGGED)})::int AS "mealLogs",
          -- Per-log flag events only, so the share's numerator matches its denominator.
          COUNT(*) FILTER (WHERE ev."isClient" AND ${type(EventType.MEAL_MEAT_FREE)} AND ev."metadata"->>'mealLogId' IS NOT NULL)::int AS "meatFreeMeals",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${prefix('FOOD_WASTE_')})::int AS "foodWasteActions",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${prefix('SWAP_')})::int AS "swaps",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${type(EventType.SHOPPING_LIST_CREATED)})::int AS "shoppingLists",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${prefix('NUTRITION_')})::int AS "nutritionActions",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${prefix('PACKAGING_')})::int AS "packagingActions",
          COUNT(*) FILTER (WHERE ev."isClient" AND ${prefix('PROCESSING_')})::int AS "processingActions"
        FROM ev
        GROUP BY 1, 2
      )
      INSERT INTO user_week_facts (
        "userId", "weekStart",
        "activeDays", "sessions", "clientEvents",
        "questsCompleted", "missionsCompletedRule", "missionsCompletedSelf",
        "missionsFailed", "challengesCompleted",
        "quizzesAnswered", "quizzesCorrect", "factsRead", "contentByDimension",
        "mealLogs", "meatFreeMeals", "foodWasteActions", "swaps", "shoppingLists",
        "nutritionActions", "packagingActions", "processingActions"
      )
      SELECT
        a."userId",
        a."weekStart",
        a."activeDays", a."sessions", a."clientEvents",
        a."questsCompleted", a."missionsCompletedRule", a."missionsCompletedSelf",
        a."missionsFailed", a."challengesCompleted",
        a."quizzesAnswered", a."quizzesCorrect", a."factsRead",
        COALESCE(cd."contentByDimension", '{}'::jsonb),
        a."mealLogs", a."meatFreeMeals", a."foodWasteActions", a."swaps", a."shoppingLists",
        a."nutritionActions", a."packagingActions", a."processingActions"
      FROM agg a
      LEFT JOIN content_dim cd ON cd."userId" = a."userId" AND cd."weekStart" = a."weekStart"`;
  }
}
