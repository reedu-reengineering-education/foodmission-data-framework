import { Injectable, Logger } from '@nestjs/common';
import { EngagementXAxis, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { BREAKDOWNS } from '../shared/breakdowns';
import { suppressSmallGroups } from '../shared/privacy';
import {
  BEHAVIOUR_MEASURES,
  CONTENT_TOTAL_BUCKETS,
  CONTENT_TYPES,
  DIMENSION_BUCKETS,
  DIMENSION_MATCH,
  DOSE_BUCKETS,
  DROPOUT_LIFETIME_BUCKETS,
  DROPOUT_WEEKS,
  ENGAGEMENT_BREAKDOWNS,
  ENGAGEMENT_METRICS,
  ENGAGEMENT_MIN_GROUP_SIZE,
  EVENT_STUDY_FROM,
  EVENT_STUDY_TO,
  RETENTION_MAX_WEEK,
  SURVIVAL_MAX_WEEK,
} from './engagement.metrics';
import { addWeeks, toIsoDate, weekStartOf } from './user-week-fact.service';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** One published value before it gets a batch id. */
export interface EngagementFactRow {
  metric: string;
  xAxis: EngagementXAxis;
  x: string;
  xIndex: number;
  series: string;
  breakdownKey: string;
  breakdownValue: string;
  value: number | null;
  nUsers: number;
}

export interface EngagementAggregationResult {
  periodStart: Date;
  periodEnd: Date;
  asOfWeek: Date;
  facts: EngagementFactRow[];
  suppressedGroups: number;
  rowsByFamily: Record<string, number>;
}

interface RawRow {
  metric: string;
  x: string;
  xIndex: number;
  series: string;
  bdKey: string;
  bdValue: string;
  value: number | null;
  nUsers: number;
}

type SensitiveKey = 'breakdownValue' | 'series' | 'x';

interface Family {
  name: string;
  /**
   * Group keys that split users into disjoint groups whose sum is published
   * elsewhere: their small groups get complementary suppression.
   */
  sensitive: SensitiveKey[];
  sql: (w: Window) => Prisma.Sql;
}

interface Window {
  start: string;
  asOf: string;
  end: string;
}

const XAXIS_BY_METRIC = new Map(
  ENGAGEMENT_METRICS.map((metric) => [metric.id, metric.xAxis]),
);

/**
 * Bucket label and sort index for a non-negative integer column:
 * `upper[i]` is the inclusive upper bound of `labels[i]`; the last label
 * takes the rest. Everything is static, so the SQL is built raw.
 */
function bucket(
  column: string,
  labels: readonly string[],
  upper: number[],
): { label: Prisma.Sql; index: Prisma.Sql } {
  const last = labels.length - 1;
  const caseOf = (value: (i: number) => string) =>
    Prisma.raw(
      `(CASE ${upper
        .map((bound, i) => `WHEN ${column} <= ${bound} THEN ${value(i)}`)
        .join(' ')} ELSE ${value(last)} END)`,
    );
  return {
    label: caseOf((i) => `'${labels[i]}'`),
    index: caseOf((i) => String(i)),
  };
}

/**
 * Behaviour measures of a user-week as rows (key, num, den, inc): the value
 * of a group is SUM(num) / SUM(den) over its rows with `inc`. Counts use
 * den = 1 (mean per user-week); the meat-free share uses meal logs.
 */
const MEASURES = Prisma.raw(`(VALUES
  ${BEHAVIOUR_MEASURES.map((measure) =>
    measure.column
      ? `('${measure.key}', g."${measure.column}"::float8, 1::float8, true)`
      : `('${measure.key}', LEAST(g."meatFreeMeals", g."mealLogs")::float8, g."mealLogs"::float8, g."mealLogs" > 0)`,
  ).join(',\n  ')}
) AS m("key", "num", "den", "inc")`);

const QM = Prisma.raw(
  `(f."questsCompleted" + f."missionsCompletedRule" + f."missionsCompletedSelf")`,
);
const CONTENT = Prisma.raw(
  `(f."questsCompleted" + f."missionsCompletedRule" + f."missionsCompletedSelf" + f."challengesCompleted" + f."quizzesAnswered" + f."factsRead")`,
);

/** Columns of user_week_facts carried into the grid (0 for weeks without a row). */
const GRID_COLUMNS = [
  'activeDays',
  'sessions',
  'questsCompleted',
  'missionsCompletedRule',
  'missionsCompletedSelf',
  'missionsFailed',
  'challengesCompleted',
  'quizzesAnswered',
  'quizzesCorrect',
  'factsRead',
  'mealLogs',
  'meatFreeMeals',
  'foodWasteActions',
  'swaps',
  'shoppingLists',
  'nutritionActions',
  'packagingActions',
  'processingActions',
];

/**
 * Shared CTEs:
 * - `pop`: users registered before the end of the snapshot week;
 * - `bd`: one row per user and breakdown ('' = everyone), so every metric
 *   is computed for all groups in one pass;
 * - `grid`: every user × week from registration (or window start) to the
 *   snapshot week, with the week's facts (0 when inactive), quests +
 *   missions completed before the week (`priorQm`) and whether the user was
 *   active in this or the 3 previous weeks.
 */
function baseCtes(w: Window): Prisma.Sql {
  const breakdownValues = Prisma.join(
    [
      Prisma.sql`(''::text, ''::text)`,
      ...ENGAGEMENT_BREAKDOWNS.map(
        (key) => Prisma.sql`(${key}::text, (${BREAKDOWNS[key].sql})::text)`,
      ),
    ],
    ', ',
  );
  const gridColumns = Prisma.raw(
    GRID_COLUMNS.map(
      (column) => `COALESCE(f."${column}", 0) AS "${column}"`,
    ).join(',\n        '),
  );
  return Prisma.sql`
    weeks AS (
      SELECT generate_series(${w.start}::date, ${w.asOf}::date, INTERVAL '1 week')::date AS "weekStart"
    ),
    pop AS (
      SELECT
        u."id" AS "userId",
        date_trunc('week', u."createdAt")::date AS "regWeek",
        to_char(u."createdAt", 'YYYY-MM') AS "cohort"
      FROM users u
      WHERE u."createdAt" < ${w.end}::date
    ),
    bd AS (
      SELECT u."id" AS "userId", b."bdKey", b."bdValue"
      FROM users u
      CROSS JOIN LATERAL (VALUES ${breakdownValues}) AS b("bdKey", "bdValue")
      WHERE u."createdAt" < ${w.end}::date
    ),
    prior AS (
      SELECT f."userId", SUM(${QM})::int AS "qm"
      FROM user_week_facts f
      WHERE f."weekStart" < ${w.start}::date
      GROUP BY 1
    ),
    grid AS (
      SELECT
        p."userId",
        p."regWeek",
        p."cohort",
        wk."weekStart",
        ((wk."weekStart" - p."regWeek") / 7)::int AS "weeksSinceReg",
        ((wk."weekStart" - ${w.start}::date) / 7)::int AS "weekIndex",
        COALESCE(f."activeDays", 0) > 0 AS "active",
        ${gridColumns},
        COALESCE(f."contentByDimension", '{}'::jsonb) AS "contentByDimension",
        COALESCE(pr."qm", 0) + COALESCE(SUM(COALESCE(${QM}, 0)) OVER (
          PARTITION BY p."userId" ORDER BY wk."weekStart"
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ), 0) AS "priorQm",
        bool_or(COALESCE(f."activeDays", 0) > 0) OVER (
          PARTITION BY p."userId" ORDER BY wk."weekStart"
          ROWS BETWEEN 3 PRECEDING AND CURRENT ROW
        ) AS "activeLast4"
      FROM pop p
      JOIN weeks wk ON wk."weekStart" >= p."regWeek"
      LEFT JOIN user_week_facts f ON f."userId" = p."userId" AND f."weekStart" = wk."weekStart"
      LEFT JOIN prior pr ON pr."userId" = p."userId"
    )`;
}

const WEEK_X = Prisma.raw(`to_char(g."weekStart", 'YYYY-MM-DD')`);

/** Inactive days after the last active week that make a drop-out. */
const DROPOUT_DAYS = Prisma.raw(String(DROPOUT_WEEKS * 7));

/**
 * Per user (all history up to the snapshot week): registration week, first
 * and last active week. A user has dropped out when `lastActive` is at
 * least DROPOUT_WEEKS before the snapshot week (`lastActive <= cutoff`).
 */
function lifeCtes(w: Window): Prisma.Sql {
  return Prisma.sql`
    act AS (
      SELECT f."userId", f."weekStart"
      FROM user_week_facts f
      WHERE f."activeDays" > 0 AND f."weekStart" <= ${w.asOf}::date
    ),
    life AS (
      SELECT
        p."userId", p."regWeek",
        MIN(a."weekStart") AS "firstActive",
        MAX(a."weekStart") AS "lastActive",
        ${w.asOf}::date - ${DROPOUT_DAYS} AS "cutoff"
      FROM pop p
      LEFT JOIN act a ON a."userId" = p."userId"
      GROUP BY 1, 2
    )`;
}

const FAMILIES: Family[] = [
  {
    name: 'engagement',
    sensitive: ['breakdownValue'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)},
      a AS (
        SELECT
          g."weekStart", g."weekIndex", bd."bdKey", bd."bdValue",
          COUNT(*)::int AS "registered",
          COUNT(*) FILTER (WHERE g."active")::int AS "active",
          COUNT(*) FILTER (WHERE g."regWeek" = g."weekStart")::int AS "new",
          AVG(g."activeDays") FILTER (WHERE g."active")::float8 AS "avgDays",
          AVG(g."sessions") FILTER (WHERE g."active")::float8 AS "avgSessions",
          COUNT(*) FILTER (WHERE g."regWeek" <= g."weekStart" - 21 AND g."weekStart" >= ${w.start}::date + 21)::int AS "eligible4",
          COUNT(*) FILTER (WHERE g."regWeek" <= g."weekStart" - 21 AND g."weekStart" >= ${w.start}::date + 21 AND NOT g."activeLast4")::int AS "inactive4"
        FROM grid g
        JOIN bd ON bd."userId" = g."userId"
        GROUP BY 1, 2, 3, 4
      )
      SELECT
        m."metric", to_char(a."weekStart", 'YYYY-MM-DD') AS "x", a."weekIndex" AS "xIndex", '' AS "series",
        a."bdKey", a."bdValue", m."value", m."nUsers"
      FROM a
      CROSS JOIN LATERAL (VALUES
        ('activeUsers', a."active"::float8, a."active"),
        ('activeRate', a."active"::float8 / NULLIF(a."registered", 0), a."registered"),
        ('newUsers', a."new"::float8, a."new"),
        ('activeDays', a."avgDays", a."active"),
        ('sessions', a."avgSessions", a."active"),
        ('inactive4w', a."inactive4"::float8 / NULLIF(a."eligible4", 0), a."eligible4")
      ) AS m("metric", "value", "nUsers")`,
  },
  {
    // Only cohorts that registered inside the window: older ones would miss
    // their first weeks.
    name: 'retention',
    sensitive: ['breakdownValue', 'series'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)}
      SELECT
        'retention' AS "metric", g."weeksSinceReg"::text AS "x", g."weeksSinceReg" AS "xIndex",
        g."cohort" AS "series", bd."bdKey", bd."bdValue",
        (COUNT(*) FILTER (WHERE g."active"))::float8 / COUNT(*) AS "value",
        COUNT(*)::int AS "nUsers"
      FROM grid g
      JOIN bd ON bd."userId" = g."userId"
      WHERE g."regWeek" >= ${w.start}::date
        AND g."weeksSinceReg" BETWEEN 0 AND ${Prisma.raw(String(RETENTION_MAX_WEEK))}
      GROUP BY g."weeksSinceReg", g."cohort", bd."bdKey", bd."bdValue"`,
  },
  {
    name: 'content',
    sensitive: ['breakdownValue'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)}
      SELECT
        'completions' AS "metric", ${WEEK_X} AS "x", g."weekIndex" AS "xIndex", c."series",
        bd."bdKey", bd."bdValue", SUM(c."n")::float8 AS "value",
        COUNT(*) FILTER (WHERE c."n" > 0)::int AS "nUsers"
      FROM grid g
      JOIN bd ON bd."userId" = g."userId"
      CROSS JOIN LATERAL (VALUES
        ('quest', g."questsCompleted"),
        ('missionRule', g."missionsCompletedRule"),
        ('missionSelf', g."missionsCompletedSelf"),
        ('challenge', g."challengesCompleted"),
        ('quiz', g."quizzesAnswered"),
        ('fact', g."factsRead")
      ) AS c("series", "n")
      GROUP BY 2, 3, 4, 5, 6
      UNION ALL
      SELECT
        'missionOutcomes', ${WEEK_X}, g."weekIndex", c."series",
        bd."bdKey", bd."bdValue", SUM(c."n")::float8,
        COUNT(*) FILTER (WHERE c."n" > 0)::int
      FROM grid g
      JOIN bd ON bd."userId" = g."userId"
      CROSS JOIN LATERAL (VALUES
        ('completed', g."missionsCompletedRule" + g."missionsCompletedSelf"),
        ('failed', g."missionsFailed")
      ) AS c("series", "n")
      GROUP BY 2, 3, 4, 5, 6
      UNION ALL
      SELECT
        'quizCorrectRate', ${WEEK_X}, g."weekIndex", '',
        bd."bdKey", bd."bdValue",
        SUM(g."quizzesCorrect")::float8 / NULLIF(SUM(g."quizzesAnswered"), 0),
        COUNT(*) FILTER (WHERE g."quizzesAnswered" > 0)::int
      FROM grid g
      JOIN bd ON bd."userId" = g."userId"
      GROUP BY 2, 3, 4, 5, 6
      UNION ALL
      SELECT
        'completionsByDimension', ${WEEK_X}, g."weekIndex", d."dimension",
        bd."bdKey", bd."bdValue", SUM(d."n"::int)::float8,
        COUNT(DISTINCT g."userId")::int
      FROM grid g
      JOIN bd ON bd."userId" = g."userId"
      CROSS JOIN LATERAL jsonb_each_text(g."contentByDimension") AS d("dimension", "n")
      GROUP BY 2, 3, 4, 5, 6`,
  },
  {
    name: 'contentDistribution',
    sensitive: ['breakdownValue', 'x'],
    sql: (w) => {
      const b = bucket('t."total"', CONTENT_TOTAL_BUCKETS, [0, 2, 5]);
      return Prisma.sql`
        WITH ${baseCtes(w)},
        t AS (
          SELECT p."userId", COALESCE(SUM(${CONTENT}), 0)::int AS "total"
          FROM pop p
          LEFT JOIN user_week_facts f ON f."userId" = p."userId" AND f."weekStart" <= ${w.asOf}::date
          GROUP BY 1
        )
        SELECT
          'contentDistribution' AS "metric", ${b.label} AS "x", ${b.index} AS "xIndex", '' AS "series",
          bd."bdKey", bd."bdValue",
          COUNT(*)::float8 / SUM(COUNT(*)) OVER (PARTITION BY bd."bdKey", bd."bdValue") AS "value",
          COUNT(*)::int AS "nUsers"
        FROM t
        JOIN bd ON bd."userId" = t."userId"
        GROUP BY 2, 3, 5, 6`;
    },
  },
  {
    name: 'behaviour',
    sensitive: ['breakdownValue'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)}
      SELECT
        'behaviour.' || m."key" AS "metric", ${WEEK_X} AS "x", g."weekIndex" AS "xIndex", '' AS "series",
        bd."bdKey", bd."bdValue",
        SUM(m."num") / NULLIF(SUM(m."den"), 0) AS "value",
        COUNT(*)::int AS "nUsers"
      FROM grid g
      JOIN bd ON bd."userId" = g."userId"
      CROSS JOIN LATERAL ${MEASURES}
      WHERE g."active" AND m."inc"
      GROUP BY 1, 2, 3, 5, 6`,
  },
  {
    name: 'doseResponse',
    sensitive: ['breakdownValue', 'series'],
    sql: (w) => {
      const b = bucket('g."priorQm"', DOSE_BUCKETS, [0, 1, 3]);
      return Prisma.sql`
        WITH ${baseCtes(w)}
        SELECT
          'dose.activeRate' AS "metric", ${WEEK_X} AS "x", g."weekIndex" AS "xIndex", ${b.label} AS "series",
          bd."bdKey", bd."bdValue",
          (COUNT(*) FILTER (WHERE g."active"))::float8 / COUNT(*) AS "value",
          COUNT(*)::int AS "nUsers"
        FROM grid g
        JOIN bd ON bd."userId" = g."userId"
        GROUP BY 2, 3, 4, 5, 6
        UNION ALL
        SELECT
          'dose.' || m."key", ${WEEK_X}, g."weekIndex", ${b.label},
          bd."bdKey", bd."bdValue",
          SUM(m."num") / NULLIF(SUM(m."den"), 0),
          COUNT(*)::int
        FROM grid g
        JOIN bd ON bd."userId" = g."userId"
        CROSS JOIN LATERAL ${MEASURES}
        WHERE g."active" AND m."inc"
        GROUP BY 1, 2, 3, 4, 5, 6`;
    },
  },
  {
    // Week 0 = first week with a completion of the anchor kind (all history).
    name: 'eventStudy',
    sensitive: ['breakdownValue'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)},
      anchors AS (
        SELECT
          f."userId",
          MIN(f."weekStart") FILTER (WHERE f."questsCompleted" > 0) AS "quest",
          MIN(f."weekStart") FILTER (WHERE f."missionsCompletedRule" + f."missionsCompletedSelf" > 0) AS "mission"
        FROM user_week_facts f
        WHERE f."weekStart" <= ${w.asOf}::date
        GROUP BY 1
      ),
      es AS (
        SELECT g.*, an."anchor", ((g."weekStart" - an."week") / 7)::int AS "offset"
        FROM grid g
        JOIN anchors a ON a."userId" = g."userId"
        CROSS JOIN LATERAL (VALUES ('quest', a."quest"), ('mission', a."mission")) AS an("anchor", "week")
        WHERE an."week" IS NOT NULL
          AND g."weekStart" BETWEEN an."week" + ${Prisma.raw(String(EVENT_STUDY_FROM * 7))}
                                AND an."week" + ${Prisma.raw(String(EVENT_STUDY_TO * 7))}
      )
      SELECT
        'event.activeRate' AS "metric", g."offset"::text AS "x", g."offset" AS "xIndex", g."anchor" AS "series",
        bd."bdKey", bd."bdValue",
        (COUNT(*) FILTER (WHERE g."active"))::float8 / COUNT(*) AS "value",
        COUNT(*)::int AS "nUsers"
      FROM es g
      JOIN bd ON bd."userId" = g."userId"
      GROUP BY 2, 3, 4, 5, 6
      UNION ALL
      SELECT
        'event.' || m."key", g."offset"::text, g."offset", g."anchor",
        bd."bdKey", bd."bdValue",
        SUM(m."num") / NULLIF(SUM(m."den"), 0),
        COUNT(*)::int
      FROM es g
      JOIN bd ON bd."userId" = g."userId"
      CROSS JOIN LATERAL ${MEASURES}
      WHERE m."inc"
      GROUP BY 1, 2, 3, 4, 5, 6`,
  },
  {
    // Users whose first two weeks are complete; cohorts inside the window.
    name: 'earlyContent',
    sensitive: ['breakdownValue', 'series'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)},
      early AS (
        SELECT
          p."userId",
          EXISTS (
            SELECT 1 FROM user_week_facts f
            WHERE f."userId" = p."userId"
              AND f."weekStart" BETWEEN p."regWeek" AND p."regWeek" + 7
              AND f."missionsCompletedRule" + f."missionsCompletedSelf" > 0
          ) AS "early"
        FROM pop p
        WHERE p."regWeek" + 7 <= ${w.asOf}::date
          AND p."regWeek" >= ${w.start}::date
      )
      SELECT
        'earlyContentRetention' AS "metric", g."weeksSinceReg"::text AS "x", g."weeksSinceReg" AS "xIndex",
        CASE WHEN e."early" THEN 'earlyMission' ELSE 'noEarlyMission' END AS "series",
        bd."bdKey", bd."bdValue",
        (COUNT(*) FILTER (WHERE g."active"))::float8 / COUNT(*) AS "value",
        COUNT(*)::int AS "nUsers"
      FROM grid g
      JOIN early e ON e."userId" = g."userId"
      JOIN bd ON bd."userId" = g."userId"
      WHERE g."weeksSinceReg" BETWEEN 0 AND ${Prisma.raw(String(RETENTION_MAX_WEEK))}
      GROUP BY 2, 3, 4, 5, 6`,
  },
  {
    name: 'dimensionMatch',
    sensitive: ['breakdownValue', 'x'],
    sql: (w) => {
      const pairs = Prisma.join(
        Object.entries(DIMENSION_MATCH).map(
          ([dimension, key]) => Prisma.sql`(${dimension}::text, ${key}::text)`,
        ),
        ', ',
      );
      const b = bucket('g."priorDim"', DIMENSION_BUCKETS, [0, 2]);
      return Prisma.sql`
        WITH ${baseCtes(w)},
        dm AS (
          SELECT * FROM (VALUES ${pairs}) AS v("dimension", "key")
        ),
        prior_dim AS (
          SELECT f."userId", d."dimension", SUM(d."n"::int)::int AS "n"
          FROM user_week_facts f
          CROSS JOIN LATERAL jsonb_each_text(f."contentByDimension") AS d("dimension", "n")
          WHERE f."weekStart" < ${w.start}::date
          GROUP BY 1, 2
        ),
        dg AS (
          SELECT
            g.*, dm."dimension", dm."key" AS "matchKey",
            COALESCE(pd."n", 0) + COALESCE(SUM(COALESCE((g."contentByDimension"->>dm."dimension")::int, 0)) OVER (
              PARTITION BY g."userId", dm."dimension" ORDER BY g."weekStart"
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ), 0) AS "priorDim"
          FROM grid g
          CROSS JOIN dm
          LEFT JOIN prior_dim pd ON pd."userId" = g."userId" AND pd."dimension" = dm."dimension"
        )
        SELECT
          'dimensionMatch' AS "metric", ${b.label} AS "x", ${b.index} AS "xIndex", g."dimension" AS "series",
          bd."bdKey", bd."bdValue",
          SUM(m."num") / NULLIF(SUM(m."den"), 0) AS "value",
          COUNT(DISTINCT g."userId")::int AS "nUsers"
        FROM dg g
        JOIN bd ON bd."userId" = g."userId"
        CROSS JOIN LATERAL ${MEASURES}
        WHERE g."active" AND m."inc" AND m."key" = g."matchKey"
        GROUP BY 2, 3, 4, 5, 6`;
    },
  },
  {
    // Weekly drop-out, never started, came back, and survival since signup.
    name: 'dropout',
    sensitive: ['breakdownValue'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)}, ${lifeCtes(w)},
      weekly AS (
        SELECT
          g."weekStart", g."weekIndex", bd."bdKey", bd."bdValue",
          COUNT(*) FILTER (WHERE g."active")::int AS "active",
          COUNT(*) FILTER (WHERE g."active" AND l."lastActive" = g."weekStart")::int AS "dropped"
        FROM grid g
        JOIN life l ON l."userId" = g."userId"
        JOIN bd ON bd."userId" = g."userId"
        WHERE g."weekStart" <= l."cutoff"
        GROUP BY 1, 2, 3, 4
      ),
      before_window AS (
        SELECT a."userId", MAX(a."weekStart") AS "lastActive"
        FROM act a
        WHERE a."weekStart" < ${w.start}::date
        GROUP BY 1
      ),
      lapses AS (
        SELECT
          g."userId", g."weekStart", g."weekIndex", g."active",
          GREATEST(bw."lastActive", MAX(CASE WHEN g."active" THEN g."weekStart" END) OVER (
            PARTITION BY g."userId" ORDER BY g."weekStart"
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          )) AS "prevActive"
        FROM grid g
        LEFT JOIN before_window bw ON bw."userId" = g."userId"
      )
      SELECT
        m."metric", to_char(a."weekStart", 'YYYY-MM-DD') AS "x", a."weekIndex" AS "xIndex", '' AS "series",
        a."bdKey", a."bdValue", m."value", m."nUsers"
      FROM weekly a
      CROSS JOIN LATERAL (VALUES
        ('dropout.weekly', a."dropped"::float8, a."dropped"),
        ('dropout.rate', a."dropped"::float8 / NULLIF(a."active", 0), a."active")
      ) AS m("metric", "value", "nUsers")
      UNION ALL
      SELECT
        'dropout.neverStarted', to_char(l."regWeek", 'YYYY-MM-DD'), ((l."regWeek" - ${w.start}::date) / 7)::int, '',
        bd."bdKey", bd."bdValue",
        (COUNT(*) FILTER (
          WHERE l."firstActive" IS NULL OR l."firstActive" > l."regWeek" + ${DROPOUT_DAYS} - 7
        ))::float8 / COUNT(*),
        COUNT(*)::int
      FROM life l
      JOIN bd ON bd."userId" = l."userId"
      WHERE l."regWeek" >= ${w.start}::date
        AND l."regWeek" + ${DROPOUT_DAYS} - 7 <= ${w.asOf}::date
      GROUP BY l."regWeek", bd."bdKey", bd."bdValue"
      UNION ALL
      SELECT
        'dropout.returned', ${WEEK_X}, g."weekIndex", '',
        bd."bdKey", bd."bdValue",
        (COUNT(*) FILTER (WHERE g."active"))::float8 / COUNT(*),
        COUNT(*)::int
      FROM lapses g
      JOIN bd ON bd."userId" = g."userId"
      WHERE g."prevActive" <= g."weekStart" - ${DROPOUT_DAYS} - 7
      GROUP BY g."weekStart", g."weekIndex", bd."bdKey", bd."bdValue"
      UNION ALL
      SELECT
        'dropout.survival', n."week"::text, n."week", '',
        bd."bdKey", bd."bdValue",
        (COUNT(*) FILTER (WHERE l."lastActive" >= l."regWeek" + 7 * n."week"))::float8 / COUNT(*),
        COUNT(*)::int
      FROM life l
      CROSS JOIN generate_series(0, ${Prisma.raw(String(SURVIVAL_MAX_WEEK))}) AS n("week")
      JOIN bd ON bd."userId" = l."userId"
      WHERE l."regWeek" >= ${w.start}::date
        AND l."regWeek" + 7 * n."week" + ${DROPOUT_DAYS} - 7 <= ${w.asOf}::date
      GROUP BY n."week", bd."bdKey", bd."bdValue"`,
  },
  {
    // Buckets split the drop-outs into disjoint groups.
    name: 'dropoutLifetime',
    sensitive: ['breakdownValue', 'x'],
    sql: (w) => {
      const b = bucket(
        '((l."lastActive" - l."regWeek") / 7)',
        DROPOUT_LIFETIME_BUCKETS,
        [0, 1, 3, 7, 12],
      );
      return Prisma.sql`
        WITH ${baseCtes(w)}, ${lifeCtes(w)}
        SELECT
          'dropout.lifetime' AS "metric", ${b.label} AS "x", ${b.index} AS "xIndex", '' AS "series",
          bd."bdKey", bd."bdValue",
          COUNT(*)::float8 / SUM(COUNT(*)) OVER (PARTITION BY bd."bdKey", bd."bdValue") AS "value",
          COUNT(*)::int AS "nUsers"
        FROM life l
        JOIN bd ON bd."userId" = l."userId"
        WHERE l."regWeek" >= ${w.start}::date
          AND l."lastActive" <= l."cutoff"
        GROUP BY 2, 3, 5, 6`;
    },
  },
  {
    // A drop-out's last active week vs. every other decided active week.
    name: 'dropoutSignals',
    sensitive: ['breakdownValue', 'series'],
    sql: (w) => Prisma.sql`
      WITH ${baseCtes(w)}, ${lifeCtes(w)},
      s AS (
        SELECT
          g."userId", bd."bdKey", bd."bdValue",
          CASE WHEN l."lastActive" = g."weekStart" THEN 'dropped' ELSE 'retained' END AS "group",
          (g."questsCompleted" + g."missionsCompletedRule" + g."missionsCompletedSelf"
            + g."challengesCompleted" + g."quizzesAnswered" + g."factsRead") > 0 AS "content",
          g."missionsFailed" > 0 AS "failedMission"
        FROM grid g
        JOIN life l ON l."userId" = g."userId"
        JOIN bd ON bd."userId" = g."userId"
        WHERE g."active" AND g."weekStart" <= l."cutoff"
      )
      SELECT
        'dropout.lastWeek' AS "metric", sig."key" AS "x", sig."idx" AS "xIndex", s."group" AS "series",
        s."bdKey", s."bdValue",
        (COUNT(*) FILTER (WHERE sig."hit"))::float8 / COUNT(*) AS "value",
        COUNT(DISTINCT s."userId")::int AS "nUsers"
      FROM s
      CROSS JOIN LATERAL (VALUES
        ('content', 0, s."content"),
        ('failedMission', 1, s."failedMission")
      ) AS sig("key", "idx", "hit")
      GROUP BY 2, 3, 4, 5, 6`,
  },
  {
    // Everything by week since registration, signup cohorts in the window.
    name: 'lifecycle',
    sensitive: ['breakdownValue'],
    sql: (w) => {
      const contentTypes = Prisma.raw(
        CONTENT_TYPES.map((t) => `('${t.key}', g."${t.column}")`).join(
          ',\n        ',
        ),
      );
      const content = Prisma.raw(
        CONTENT_TYPES.map((t) => `g."${t.column}"`).join(' + '),
      );
      return Prisma.sql`
        WITH ${baseCtes(w)}, ${lifeCtes(w)},
        lg AS (
          SELECT
            g.*,
            SUM(${content}) OVER (
              PARTITION BY g."userId" ORDER BY g."weekStart"
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS "cumContent"
          FROM grid g
          WHERE g."regWeek" >= ${w.start}::date
            AND g."weeksSinceReg" BETWEEN 0 AND ${Prisma.raw(String(RETENTION_MAX_WEEK))}
        ),
        a AS (
          SELECT
            g."weeksSinceReg" AS "n", bd."bdKey", bd."bdValue",
            COUNT(*)::int AS "users",
            COUNT(*) FILTER (WHERE g."active")::int AS "active",
            AVG(g."activeDays") FILTER (WHERE g."active")::float8 AS "avgDays",
            AVG(g."sessions") FILTER (WHERE g."active")::float8 AS "avgSessions",
            AVG(g."cumContent")::float8 AS "avgCum",
            COUNT(*) FILTER (WHERE g."cumContent" > 0)::int AS "activated",
            SUM(g."quizzesCorrect")::float8 AS "quizCorrect",
            SUM(g."quizzesAnswered")::float8 AS "quizAnswered",
            COUNT(*) FILTER (WHERE g."quizzesAnswered" > 0)::int AS "quizUsers"
          FROM lg g
          JOIN bd ON bd."userId" = g."userId"
          GROUP BY 1, 2, 3
        )
        SELECT
          m."metric", a."n"::text AS "x", a."n" AS "xIndex", '' AS "series",
          a."bdKey", a."bdValue", m."value", m."nUsers"
        FROM a
        CROSS JOIN LATERAL (VALUES
          ('life.activeRate', a."active"::float8 / a."users", a."users"),
          ('life.activeDays', a."avgDays", a."active"),
          ('life.sessions', a."avgSessions", a."active"),
          ('life.cumulativeContent', a."avgCum", a."users"),
          ('life.activated', a."activated"::float8 / a."users", a."users"),
          ('life.quizCorrectRate', a."quizCorrect" / NULLIF(a."quizAnswered", 0), a."quizUsers")
        ) AS m("metric", "value", "nUsers")
        UNION ALL
        SELECT
          'life.content', g."weeksSinceReg"::text, g."weeksSinceReg", c."series",
          bd."bdKey", bd."bdValue", SUM(c."n")::float8 / COUNT(*), COUNT(*)::int
        FROM lg g
        JOIN bd ON bd."userId" = g."userId"
        CROSS JOIN LATERAL (VALUES
        ${contentTypes}
        ) AS c("series", "n")
        GROUP BY g."weeksSinceReg", c."series", bd."bdKey", bd."bdValue"
        UNION ALL
        SELECT
          'life.' || m."key", g."weeksSinceReg"::text, g."weeksSinceReg", '',
          bd."bdKey", bd."bdValue",
          SUM(m."num") / NULLIF(SUM(m."den"), 0),
          COUNT(*)::int
        FROM lg g
        JOIN bd ON bd."userId" = g."userId"
        CROSS JOIN LATERAL ${MEASURES}
        WHERE g."active" AND m."inc"
        GROUP BY 1, g."weeksSinceReg", bd."bdKey", bd."bdValue"
        UNION ALL
        SELECT
          'life.dropoutRisk', n."week"::text, n."week", '',
          bd."bdKey", bd."bdValue",
          (COUNT(*) FILTER (WHERE l."lastActive" = l."regWeek" + 7 * n."week"))::float8 / COUNT(*),
          COUNT(*)::int
        FROM life l
        CROSS JOIN generate_series(0, ${Prisma.raw(String(RETENTION_MAX_WEEK))}) AS n("week")
        JOIN bd ON bd."userId" = l."userId"
        WHERE l."regWeek" >= ${w.start}::date
          AND l."lastActive" >= l."regWeek" + 7 * n."week"
          AND l."regWeek" + 7 * n."week" <= l."cutoff"
        GROUP BY n."week", bd."bdKey", bd."bdValue"`;
    },
  },
];

function round(value: number | null): number | null {
  return value === null || !Number.isFinite(value)
    ? null
    : Math.round(value * 10000) / 10000;
}

/**
 * Computes the full snapshot "as of week W" from user_week_facts.
 *
 * Each family runs as one query that returns long rows for every breakdown
 * group at once; small groups are then dropped with complementary
 * suppression (k = ENGAGEMENT_MIN_GROUP_SIZE) before anything is stored.
 */
@Injectable()
export class EngagementAggregator {
  private readonly logger = new Logger(EngagementAggregator.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Snapshot week = the last ISO week that ends on or before `periodEnd`;
   * the window starts at the week of `periodStart`.
   */
  static window(periodStart: Date, periodEnd: Date) {
    const asOfWeek = addWeeks(weekStartOf(periodEnd), -1);
    const start = weekStartOf(periodStart);
    return { start, asOfWeek, end: addWeeks(asOfWeek, 1) };
  }

  async aggregate(
    periodStart: Date,
    periodEnd: Date,
    db: Db = this.prisma,
  ): Promise<EngagementAggregationResult> {
    const { start, asOfWeek, end } = EngagementAggregator.window(
      periodStart,
      periodEnd,
    );
    const w: Window = {
      start: toIsoDate(start),
      asOf: toIsoDate(asOfWeek),
      end: toIsoDate(end),
    };

    const facts: EngagementFactRow[] = [];
    const rowsByFamily: Record<string, number> = {};
    let suppressedGroups = 0;

    for (const family of FAMILIES) {
      const raw = await db.$queryRaw<RawRow[]>(family.sql(w));
      const rows = raw
        .filter((row) => Number(row.nUsers) > 0)
        .map((row) => ({
          group: {
            metric: row.metric,
            x: row.x,
            series: row.series,
            breakdownKey: row.bdKey,
            breakdownValue: row.bdValue,
          },
          row,
        }));
      // Only the listed keys may differ inside a partition; the others
      // (metric, x, series, breakdownKey) identify it.
      const result = suppressSmallGroups(
        rows,
        (r) => Number(r.row.nUsers),
        family.sensitive,
        ENGAGEMENT_MIN_GROUP_SIZE,
      );
      suppressedGroups += result.suppressedGroups;
      rowsByFamily[family.name] = result.rows.length;

      for (const { row } of result.rows) {
        const xAxis = XAXIS_BY_METRIC.get(row.metric);
        if (!xAxis)
          throw new Error(`Metric ${row.metric} is not in the catalog`);
        facts.push({
          metric: row.metric,
          xAxis,
          x: row.x,
          xIndex: Number(row.xIndex),
          series: row.series ?? '',
          breakdownKey: row.bdKey,
          breakdownValue: row.bdValue,
          value: round(row.value === null ? null : Number(row.value)),
          nUsers: Number(row.nUsers),
        });
      }
    }

    this.logger.log(
      `Engagement snapshot ${w.start} → ${w.asOf}: ${facts.length} rows, ${suppressedGroups} suppressed`,
    );

    return {
      periodStart: start,
      periodEnd: end,
      asOfWeek,
      facts,
      suppressedGroups,
      rowsByFamily,
    };
  }
}
