import { EngagementXAxis } from '@prisma/client';
import { BreakdownKey } from '../shared/breakdowns';

/**
 * Catalog of the published engagement metrics. The SQL lives in
 * engagement.aggregator.ts; this file is the single list of ids, titles,
 * units and axes that the aggregator writes and the admin API describes.
 *
 * Every value is computed from user_week_facts (a temp table built from the
 * ledger at generation, see UserWeekFactService) and published per breakdown
 * group only when it represents at least ENGAGEMENT_MIN_GROUP_SIZE users.
 */

/** k for the published engagement batch. */
export const ENGAGEMENT_MIN_GROUP_SIZE = 5;

/** One breakdown at a time; region is too fine for published data. */
export const ENGAGEMENT_BREAKDOWNS: readonly BreakdownKey[] = [
  'country',
  'ageGroup',
  'gender',
  'segment',
  'language',
  'educationLevel',
  'motivation',
];

/** Weeks since registration covered by retention curves. */
export const RETENTION_MAX_WEEK = 26;
/** Event-study window around the first completion. */
export const EVENT_STUDY_FROM = -4;
export const EVENT_STUDY_TO = 8;
/** Daily runs cover at most this many weeks back from the snapshot week. */
export const MAX_SNAPSHOT_WEEKS = 104;

export type EngagementUnit = 'users' | 'share' | 'count' | 'perUser';

export interface EngagementMetric {
  id: string;
  family:
    | 'engagement'
    | 'content'
    | 'behaviour'
    | 'doseResponse'
    | 'eventStudy'
    | 'earlyContent'
    | 'dimensionMatch';
  title: string;
  description: string;
  xAxis: EngagementXAxis;
  unit: EngagementUnit;
  /** What `series` holds, if anything. */
  series?: string;
}

/**
 * Behaviour measures (per user-week). `meatFreeShare` is a ratio over meal
 * logs; the rest are event counts.
 */
export const BEHAVIOUR_MEASURES = [
  { key: 'mealLogs', column: 'mealLogs', title: 'Meal logs' },
  { key: 'meatFreeShare', column: null, title: 'Meat-free share of meals' },
  {
    key: 'foodWasteActions',
    column: 'foodWasteActions',
    title: 'Food-waste actions',
  },
  { key: 'swaps', column: 'swaps', title: 'Food swaps' },
  { key: 'shoppingLists', column: 'shoppingLists', title: 'Shopping lists' },
  {
    key: 'nutritionActions',
    column: 'nutritionActions',
    title: 'Nutrition actions',
  },
  {
    key: 'packagingActions',
    column: 'packagingActions',
    title: 'Packaging actions',
  },
  {
    key: 'processingActions',
    column: 'processingActions',
    title: 'Processing / production checks',
  },
] as const;

export type BehaviourMeasureKey = (typeof BEHAVIOUR_MEASURES)[number]['key'];

/**
 * Learning dimension → the behaviour measure that belongs to it. A dimension
 * without a matching client event is left out rather than approximated.
 */
export const DIMENSION_MATCH: Record<string, BehaviourMeasureKey> = {
  FOOD_WASTE: 'foodWasteActions',
  DIET_CHANGES: 'meatFreeShare',
  NUTRITION_VALUES: 'nutritionActions',
  PRODUCT_CHOICES: 'swaps',
  PACKAGING: 'packagingActions',
  PRODUCTION_METHODS: 'processingActions',
};

/** Content types counted as "completed content". */
export const CONTENT_TYPES = [
  { key: 'quest', column: 'questsCompleted', title: 'Quests' },
  {
    key: 'missionRule',
    column: 'missionsCompletedRule',
    title: 'Missions (rule-verified)',
  },
  {
    key: 'missionSelf',
    column: 'missionsCompletedSelf',
    title: 'Missions (self-reported)',
  },
  { key: 'challenge', column: 'challengesCompleted', title: 'Challenges' },
  { key: 'quiz', column: 'quizzesAnswered', title: 'Quizzes answered' },
  { key: 'fact', column: 'factsRead', title: 'Food facts read' },
] as const;

/** Buckets of cumulative quests + missions completed (dose-response). */
export const DOSE_BUCKETS = ['0', '1', '2-3', '4+'] as const;
/** Buckets of cumulative content items per user (distribution). */
export const CONTENT_TOTAL_BUCKETS = ['0', '1-2', '3-5', '6+'] as const;
/** Buckets of cumulative content in one dimension (dimension match). */
export const DIMENSION_BUCKETS = ['0', '1-2', '3+'] as const;

export const EVENT_STUDY_ANCHORS = [
  { key: 'quest', title: 'First quest completed' },
  { key: 'mission', title: 'First mission completed' },
] as const;

export const EARLY_CONTENT_GROUPS = [
  { key: 'earlyMission', title: 'Mission completed in first 2 weeks' },
  { key: 'noEarlyMission', title: 'No mission in first 2 weeks' },
] as const;

const ACTIVE =
  'Active = at least one client-originated event that week (rewards, rule-engine and seed events do not count).';

const behaviourMetrics = (
  family: 'behaviour' | 'doseResponse' | 'eventStudy',
  prefix: string,
  xAxis: EngagementXAxis,
  base: string,
  series?: string,
): EngagementMetric[] =>
  BEHAVIOUR_MEASURES.map((measure) => ({
    id: `${prefix}.${measure.key}`,
    family,
    title: measure.title,
    description:
      measure.key === 'meatFreeShare'
        ? `${base} Meat-free meals / confirmed meal logs, over user-weeks with at least one meal log.`
        : `${base} Mean ${measure.title.toLowerCase()} per user-week.`,
    xAxis,
    unit: measure.key === 'meatFreeShare' ? 'share' : 'perUser',
    series,
  }));

export const ENGAGEMENT_METRICS: EngagementMetric[] = [
  // ── A. Engagement over time ──────────────────────────────
  {
    id: 'activeUsers',
    family: 'engagement',
    title: 'Weekly active users',
    description: `Distinct active users per ISO week. ${ACTIVE}`,
    xAxis: 'CALENDAR_WEEK',
    unit: 'users',
  },
  {
    id: 'activeRate',
    family: 'engagement',
    title: 'Share of registered users active',
    description: `Active users / users registered by the end of the week. ${ACTIVE}`,
    xAxis: 'CALENDAR_WEEK',
    unit: 'share',
  },
  {
    id: 'newUsers',
    family: 'engagement',
    title: 'New registrations',
    description: 'Users registered in the week.',
    xAxis: 'CALENDAR_WEEK',
    unit: 'users',
  },
  {
    id: 'activeDays',
    family: 'engagement',
    title: 'Active days per active user',
    description: `Mean number of days with activity (0–7) per active user. ${ACTIVE}`,
    xAxis: 'CALENDAR_WEEK',
    unit: 'perUser',
  },
  {
    id: 'sessions',
    family: 'engagement',
    title: 'App sessions per active user',
    description: 'Mean APP_SESSION_OPENED events per active user.',
    xAxis: 'CALENDAR_WEEK',
    unit: 'perUser',
  },
  {
    id: 'inactive4w',
    family: 'engagement',
    title: 'Inactive for 4 weeks',
    description:
      'Share of users registered at least 4 weeks earlier who were not active in this week or the 3 before.',
    xAxis: 'CALENDAR_WEEK',
    unit: 'share',
  },
  {
    id: 'retention',
    family: 'engagement',
    title: 'Retention by signup cohort',
    description: `Share of a registration-month cohort active N weeks after registration, over the cohort members who have reached week N. ${ACTIVE}`,
    xAxis: 'WEEKS_SINCE_REG',
    unit: 'share',
    series: 'cohort',
  },

  // ── B. Content consumption ───────────────────────────────
  {
    id: 'completions',
    family: 'content',
    title: 'Weekly completions by content type',
    description:
      'Completed items per week from the event ledger: QUEST_COMPLETED, MISSION_COMPLETED (split rule engine / self-reported), CHALLENGE_COMPLETED, QUIZ_ANSWERED (first answer) and LEARNING_FACT_READ (first read).',
    xAxis: 'CALENDAR_WEEK',
    unit: 'count',
    series: 'contentType',
  },
  {
    id: 'completionsByDimension',
    family: 'content',
    title: 'Weekly completions by learning dimension',
    description:
      "All completed content items per week, by the item's learning dimension (quizzes and facts via their topic).",
    xAxis: 'CALENDAR_WEEK',
    unit: 'count',
    series: 'dimension',
  },
  {
    id: 'quizCorrectRate',
    family: 'content',
    title: 'Quiz first-answer correct rate',
    description: 'Correct first answers / first answers in the week.',
    xAxis: 'CALENDAR_WEEK',
    unit: 'share',
  },
  {
    id: 'missionOutcomes',
    family: 'content',
    title: 'Mission outcomes',
    description: 'Missions completed and failed (window ended or given up).',
    xAxis: 'CALENDAR_WEEK',
    unit: 'count',
    series: 'outcome',
  },
  {
    id: 'contentDistribution',
    family: 'content',
    title: 'Content consumed per user',
    description:
      'Share of registered users by the total number of content items completed up to the snapshot week.',
    xAxis: 'CONTENT_BUCKET',
    unit: 'share',
  },

  // ── C. Behaviour over time ───────────────────────────────
  ...behaviourMetrics(
    'behaviour',
    'behaviour',
    'CALENDAR_WEEK',
    `Per ISO week, over active users. ${ACTIVE}`,
  ),

  // ── D1. Dose-response ────────────────────────────────────
  {
    id: 'dose.activeRate',
    family: 'doseResponse',
    title: 'Active share',
    description:
      'Share of registered users active in the week, by quests + missions completed before that week.',
    xAxis: 'CALENDAR_WEEK',
    unit: 'share',
    series: 'doseBucket',
  },
  ...behaviourMetrics(
    'doseResponse',
    'dose',
    'CALENDAR_WEEK',
    'Per ISO week, over active users, by quests + missions completed before that week.',
    'doseBucket',
  ),

  // ── D2. Event study ──────────────────────────────────────
  {
    id: 'event.activeRate',
    family: 'eventStudy',
    title: 'Active share',
    description:
      'Share of users active N weeks before/after the week of their first completion (week 0).',
    xAxis: 'WEEKS_FROM_FIRST_COMPLETION',
    unit: 'share',
    series: 'anchor',
  },
  ...behaviourMetrics(
    'eventStudy',
    'event',
    'WEEKS_FROM_FIRST_COMPLETION',
    'Mean per user N weeks before/after the week of their first completion (week 0); inactive weeks count as 0.',
    'anchor',
  ),

  // ── D3. Early content → retention ────────────────────────
  {
    id: 'earlyContentRetention',
    family: 'earlyContent',
    title: 'Retention by early mission completion',
    description: `Share active N weeks after registration, for users who did / did not complete a mission in their first 2 weeks (users registered at least 2 weeks before the snapshot). ${ACTIVE}`,
    xAxis: 'WEEKS_SINCE_REG',
    unit: 'share',
    series: 'earlyGroup',
  },

  // ── D4. Dimension match ──────────────────────────────────
  {
    id: 'dimensionMatch',
    family: 'dimensionMatch',
    title: 'Content in a dimension vs. its behaviour',
    description:
      "Per learning dimension: the dimension's matching behaviour per active user-week, by content completed in that dimension before the week. " +
      'FOOD_WASTE → food-waste actions, DIET_CHANGES → meat-free share, NUTRITION_VALUES → nutrition actions, ' +
      'PRODUCT_CHOICES → swaps, PACKAGING → packaging actions, PRODUCTION_METHODS → processing checks.',
    xAxis: 'CONTENT_BUCKET',
    unit: 'perUser',
    series: 'dimension',
  },
];

export const ENGAGEMENT_METRIC_IDS = new Set(
  ENGAGEMENT_METRICS.map((metric) => metric.id),
);

/** Labels for the codes stored in `series` / `x`. */
export const ENGAGEMENT_LABELS: Record<string, Record<string, string>> = {
  contentType: Object.fromEntries(CONTENT_TYPES.map((t) => [t.key, t.title])),
  outcome: {
    completed: 'Completed',
    failed: 'Failed',
  },
  anchor: Object.fromEntries(EVENT_STUDY_ANCHORS.map((a) => [a.key, a.title])),
  earlyGroup: Object.fromEntries(
    EARLY_CONTENT_GROUPS.map((g) => [g.key, g.title]),
  ),
  doseBucket: Object.fromEntries(
    DOSE_BUCKETS.map((b) => [b, `${b} completed`]),
  ),
  /** The behaviour each learning dimension is compared with. */
  dimensionMeasure: Object.fromEntries(
    Object.entries(DIMENSION_MATCH).map(([dimension, key]) => [
      dimension,
      BEHAVIOUR_MEASURES.find((measure) => measure.key === key)?.title ?? key,
    ]),
  ),
};
