#!/usr/bin/env ts-node

/**
 * Demo data for the engagement vs. content analytics (src/analytics/engagement).
 *
 *   npm run db:seed:engagement-demo                 # clean + seed (defaults below)
 *   npm run db:seed:engagement-demo -- --users=800 --weeks=30 --seed=7
 *   npm run db:clean:engagement-demo                # remove the demo users again
 *
 * Creates separate demo users (keycloakId `demo-engagement-*`, existing users
 * are not touched) with registrations spread over the last `--weeks` weeks,
 * demographics spread so most single-breakdown groups reach 5 users, and
 * user_events that show recognisable patterns:
 * - activity fades with time since registration;
 * - users complete real catalog content (quests, missions, challenges,
 *   quizzes, food facts), mostly in one or two focus dimensions;
 * - completed content raises activity and the behaviour that matches its
 *   dimension (meat-free meals, food-waste actions, swaps, …).
 *
 * Events are written with createMany, so no rules, badges, wallet entries or
 * progress rows are created: only the ledger the analytics read. They use real
 * sources (not `seed`, which analytics ignore) and carry `metadata.demo = true`
 * plus a `demo-engagement:` idempotency key. Deleting a demo user cascades to
 * its events.
 *
 * Afterwards generate a batch on /batches (Engagement), approve and publish it.
 * Batches already generated keep their aggregates after `clean`; reject or
 * supersede them there.
 *
 * Refuses to run unless DATABASE_URL points at localhost.
 */

import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { EventSource, EventType } from '../../src/events/event-types';

const PREFIX = 'demo-engagement';
const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const CHUNK = 5000;

// ── Options ───────────────────────────────────────────────

function option(name: string, fallback: number): number {
  const arg = process.argv.find((a) => a.startsWith(`--${name}=`));
  const value = arg ? Number(arg.split('=')[1]) : fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} must be a positive number`);
  }
  return value;
}

const MODE = process.argv[2] === 'clean' ? 'clean' : 'seed';
const USERS = option('users', 600);
const WEEKS = option('weeks', 26);
const SEED = option('seed', 42);

function assertLocalDatabase() {
  const url = process.env.DATABASE_URL ?? '';
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    // fall through
  }
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    console.error(
      `Refusing to run: DATABASE_URL must point at localhost (got "${host || 'unset'}").`,
    );
    process.exit(1);
  }
}

// ── Deterministic randomness ──────────────────────────────

let state = SEED >>> 0;
/** mulberry32 */
function rand(): number {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rand() < p;
const pick = <T>(items: readonly T[]): T =>
  items[Math.floor(rand() * items.length)];
function weighted<T>(items: readonly (readonly [T, number])[]): T {
  const total = items.reduce((sum, [, w]) => sum + w, 0);
  let r = rand() * total;
  for (const [item, w] of items) {
    if ((r -= w) <= 0) return item;
  }
  return items[items.length - 1][0];
}
/** Knuth; fine for the small means used here. */
function poisson(mean: number): number {
  const limit = Math.exp(-mean);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rand();
  } while (p > limit);
  return k - 1;
}

// ── Demographics ──────────────────────────────────────────

const COUNTRIES = [
  ['DE', 'de', 30],
  ['IT', 'it', 22],
  ['ES', 'es', 20],
  ['PL', 'pl', 16],
  ['GR', 'el', 12],
] as const;
const GENDERS = [
  ['FEMALE', 46],
  ['MALE', 44],
  ['OTHER', 4],
  ['PREFER_NOT_TO_SAY', 3],
  [null, 3],
] as const;
const SEGMENTS = [
  ['BEGINNER', 45],
  ['INTERMEDIATE', 35],
  ['ADVANCED', 20],
] as const;
const EDUCATION = [
  ['SECONDARY', 25],
  ['VOCATIONAL', 15],
  ['BACHELORS', 28],
  ['MASTERS', 22],
  ['DOCTORATE', 5],
  [null, 5],
] as const;
const MOTIVATIONS = [
  ['SUSTAINABLE_HABITS', 40],
  ['PLANETARY_IMPACT', 30],
  ['SUSTAINABILITY_KNOWLEDGE', 20],
  [null, 10],
] as const;

// ── Behaviour per learning dimension ──────────────────────

/** Event types users produce more of after content in that dimension. */
const DIMENSION_BEHAVIOUR: Record<string, string[]> = {
  FOOD_WASTE: [
    EventType.FOOD_WASTE_FRIDGE_PANTRY_CHECKED,
    EventType.FOOD_WASTE_MEAL_PLANNED,
    EventType.FOOD_WASTE_LOGGED,
    EventType.FOOD_WASTE_HALF_PLATE_SAVED,
  ],
  PRODUCT_CHOICES: [
    EventType.SWAP_BEEF_TO_LEGUMES,
    EventType.SWAP_SUGARY_DRINK_TO_WATER,
    EventType.SWAP_SNACK_TO_FRUIT_NUTS,
    EventType.SWAP_READY_MEAL_TO_HOMECOOKED,
  ],
  NUTRITION_VALUES: [
    EventType.NUTRITION_FRUIT_VEG_SERVING_ADDED,
    EventType.NUTRITION_WHOLEGRAIN_CHOSEN,
    EventType.NUTRITION_PROTEIN_INCLUDED,
  ],
  PACKAGING: [
    EventType.PACKAGING_RECYCLING_LABEL_READ,
    EventType.PACKAGING_MATERIAL_OBSERVED,
    EventType.PACKAGING_REUSABLE_SPOT_CHOSEN,
  ],
  PRODUCTION_METHODS: [
    EventType.PROCESSING_NOVA_CHECKED,
    EventType.PROCESSING_INGREDIENTS_REVIEWED,
    EventType.PROCESSING_PRODUCTION_METHOD_CHECKED,
  ],
};

// ── Catalog ───────────────────────────────────────────────

interface Item {
  id: string;
  dimension: string;
}
interface Catalog {
  dimensions: string[];
  quests: Item[];
  missions: Item[];
  challenges: Item[];
  quizzes: Item[];
  facts: Item[];
}

async function loadCatalog(prisma: PrismaClient): Promise<Catalog> {
  const [quests, missions, challenges, quizzes, facts, dimensions] =
    await Promise.all([
      prisma.quest.findMany({
        where: { available: true },
        select: { id: true, dimension: { select: { code: true } } },
      }),
      prisma.mission.findMany({
        where: { available: true },
        select: { id: true, dimension: { select: { code: true } } },
      }),
      prisma.challenge.findMany({
        where: { available: true },
        select: { id: true, dimension: { select: { code: true } } },
      }),
      prisma.quiz.findMany({
        where: { available: true },
        select: {
          id: true,
          topic: { select: { dimension: { select: { code: true } } } },
        },
      }),
      prisma.foodFact.findMany({
        where: { available: true },
        select: {
          id: true,
          topic: { select: { dimension: { select: { code: true } } } },
        },
      }),
      prisma.dimension.findMany({ select: { code: true } }),
    ]);
  return {
    dimensions: dimensions.map((d) => d.code),
    quests: quests.map((q) => ({ id: q.id, dimension: q.dimension.code })),
    missions: missions.map((m) => ({ id: m.id, dimension: m.dimension.code })),
    challenges: challenges.map((c) => ({
      id: c.id,
      dimension: c.dimension.code,
    })),
    quizzes: quizzes.map((q) => ({
      id: q.id,
      dimension: q.topic.dimension.code,
    })),
    facts: facts.map((f) => ({ id: f.id, dimension: f.topic.dimension.code })),
  };
}

// ── Simulation ────────────────────────────────────────────

type Kind = 'quest' | 'mission' | 'challenge' | 'quiz' | 'fact';

function simulateUser(
  index: number,
  userId: string,
  registeredAt: Date,
  now: Date,
  catalog: Catalog,
): Prisma.UserEventCreateManyInput[] {
  const events: Prisma.UserEventCreateManyInput[] = [];
  let n = 0;
  const add = (
    eventType: string,
    source: string,
    createdAt: Date,
    metadata: Record<string, unknown> = {},
  ) => {
    if (createdAt >= now) return;
    events.push({
      userId,
      eventType,
      source,
      createdAt,
      metadata: { ...metadata, demo: true },
      idempotencyKey: `${PREFIX}:${index}:${n++}`,
    });
  };

  // Personal traits: how engaged, how quickly it fades, which dimensions.
  const propensity = Math.pow(rand(), 0.8);
  const decay = 0.82 + rand() * 0.14;
  const focus = [pick(catalog.dimensions), pick(catalog.dimensions)];
  const done = new Set<string>();
  const doneByDimension: Record<string, number> = {};
  let completed = 0;

  add(EventType.USER_REGISTERED, EventSource.API, registeredAt, {
    source: EventSource.API,
  });

  const weeks = Math.ceil((now.getTime() - registeredAt.getTime()) / WEEK);

  for (let w = 0; w <= weeks; w++) {
    const weekStart = registeredAt.getTime() + w * WEEK;
    const at = (day: number) =>
      new Date(
        weekStart +
          day * DAY +
          (7 + Math.floor(rand() * 15)) * 3600 * 1000 +
          Math.floor(rand() * 3600) * 1000,
      );

    // Content keeps users around: each completion lifts the weekly chance.
    const pActive = Math.min(
      0.95,
      propensity * Math.pow(decay, w) + Math.min(0.35, completed * 0.04),
    );
    if (!chance(pActive)) continue;

    // Sessions on 1–5 days.
    const days = 1 + Math.min(4, poisson(1 + 2 * propensity));
    for (let d = 0; d < days; d++) {
      add(EventType.APP_SESSION_OPENED, EventSource.APP, at(d), {
        sessionId: randomUUID(),
        platform: index % 3 === 0 ? 'ios' : 'android',
      });
    }

    // Content: mostly in the focus dimensions, each item once.
    const items = poisson(0.4 + 1.6 * propensity);
    for (let i = 0; i < items; i++) {
      const kind = weighted<Kind>([
        ['quiz', 35],
        ['fact', 30],
        ['mission', 20],
        ['challenge', 8],
        ['quest', completed >= 3 ? 7 : 0],
      ]);
      const pool = {
        quest: catalog.quests,
        mission: catalog.missions,
        challenge: catalog.challenges,
        quiz: catalog.quizzes,
        fact: catalog.facts,
      }[kind].filter((item) => !done.has(item.id));
      if (pool.length === 0) continue;
      const preferred = pool.filter((item) => focus.includes(item.dimension));
      const item = pick(
        preferred.length > 0 && chance(0.75) ? preferred : pool,
      );
      done.add(item.id);
      completed++;
      doneByDimension[item.dimension] =
        (doneByDimension[item.dimension] ?? 0) + 1;
      const when = at(Math.floor(rand() * 7));

      switch (kind) {
        case 'quiz':
          add(EventType.QUIZ_ANSWERED, EventSource.LEARNING, when, {
            quizId: item.id,
            isCorrect: chance(0.55 + Math.min(0.3, completed * 0.01)),
            source: EventSource.API,
          });
          break;
        case 'fact':
          add(EventType.LEARNING_FACT_READ, EventSource.LEARNING, when, {
            foodFactId: item.id,
            source: EventSource.API,
          });
          break;
        case 'mission':
          if (chance(0.15)) {
            add(EventType.MISSION_FAILED, EventSource.MISSION, when, {
              missionId: item.id,
              source: 'RULE_ENGINE',
            });
          } else {
            add(EventType.MISSION_COMPLETED, EventSource.MISSION, when, {
              missionId: item.id,
              source: chance(0.6) ? 'RULE_ENGINE' : EventSource.API,
            });
          }
          break;
        case 'challenge':
          add(EventType.CHALLENGE_COMPLETED, EventSource.CHALLENGE, when, {
            challengeId: item.id,
            source: EventSource.API,
          });
          break;
        case 'quest':
          add(EventType.QUEST_COMPLETED, EventSource.QUEST, when, {
            questId: item.id,
            source: 'QUEST_PROGRESS',
          });
          break;
      }
    }

    // Meals: the meat-free share grows with diet content.
    const diet = doneByDimension.DIET_CHANGES ?? 0;
    const meals = poisson(1 + 4 * propensity);
    for (let m = 0; m < meals; m++) {
      const mealLogId = randomUUID();
      const when = at(Math.floor(rand() * 7));
      add(EventType.MEAL_LOGGED, EventSource.MEAL_LOG, when, {
        mealLogId,
        source: EventSource.API,
      });
      if (chance(Math.min(0.85, 0.3 + 0.06 * diet))) {
        add(EventType.MEAL_MEAT_FREE, EventSource.MEAL_LOG, when, {
          mealLogId,
          flagSource: 'user',
        });
      }
    }

    // Dimension behaviour grows with content in that dimension.
    for (const [dimension, types] of Object.entries(DIMENSION_BEHAVIOUR)) {
      const count = poisson(
        0.15 + 0.3 * propensity + 0.25 * (doneByDimension[dimension] ?? 0),
      );
      for (let a = 0; a < count; a++) {
        add(pick(types), EventSource.QUICK_ACTION, at(Math.floor(rand() * 7)));
      }
    }

    if (chance(0.25 * propensity + 0.05)) {
      add(
        EventType.SHOPPING_LIST_CREATED,
        EventSource.SHOPPING_LIST,
        at(Math.floor(rand() * 7)),
        { shoppingListId: randomUUID() },
      );
    }
  }

  return events;
}

// ── Commands ──────────────────────────────────────────────

async function clean(prisma: PrismaClient) {
  const { count } = await prisma.user.deleteMany({
    where: { keycloakId: { startsWith: `${PREFIX}-` } },
  });
  console.log(
    `Removed ${count} demo users (with their events).`,
  );
}

async function seed(prisma: PrismaClient) {
  const catalog = await loadCatalog(prisma);
  const missing = (['quests', 'missions', 'quizzes', 'facts'] as const).filter(
    (key) => catalog[key].length === 0,
  );
  if (catalog.dimensions.length === 0 || missing.length > 0) {
    throw new Error(
      `The learning catalog is empty (${missing.join(', ') || 'dimensions'}). Run the normal seed first.`,
    );
  }

  await clean(prisma);

  const now = new Date();
  const start = now.getTime() - WEEKS * WEEK;
  // Registrations grow over time, none in the last week.
  const lastRegistration = now.getTime() - WEEK;

  const users: Prisma.UserCreateManyInput[] = [];
  const registered: Date[] = [];
  for (let i = 0; i < USERS; i++) {
    const t = start + Math.sqrt(rand()) * (lastRegistration - start);
    const createdAt = new Date(t);
    const [country, language] = weighted(
      COUNTRIES.map(([c, l, w]) => [[c, l], w] as const),
    );
    const motivation = weighted(MOTIVATIONS);
    registered.push(createdAt);
    users.push({
      id: randomUUID(),
      keycloakId: `${PREFIX}-${i}`,
      email: `${PREFIX}-${i}@example.invalid`,
      firstName: 'Demo',
      lastName: `User ${i}`,
      createdAt,
      country,
      language: chance(0.9) ? language : 'en',
      gender: weighted(GENDERS),
      yearOfBirth: chance(0.95)
        ? 1950 + Math.floor(Math.pow(rand(), 0.8) * 57)
        : null,
      educationLevel: weighted(EDUCATION),
      segment: weighted(SEGMENTS),
      preferences: motivation ? { motivation } : {},
    });
  }
  await prisma.user.createMany({ data: users });

  let total = 0;
  let buffer: Prisma.UserEventCreateManyInput[] = [];
  const flush = async () => {
    for (let i = 0; i < buffer.length; i += CHUNK) {
      await prisma.userEvent.createMany({ data: buffer.slice(i, i + CHUNK) });
    }
    total += buffer.length;
    buffer = [];
  };
  for (let i = 0; i < users.length; i++) {
    buffer.push(...simulateUser(i, users[i].id!, registered[i], now, catalog));
    if (buffer.length >= CHUNK * 4) await flush();
  }
  await flush();

  const first = new Date(start).toISOString().slice(0, 10);
  console.log(
    `Created ${users.length} demo users registered from ${first} and ${total} events.`,
  );
  console.log(
    `Next: /batches → Engagement → Generate with first day ${first} and last day yesterday, then approve and publish.`,
  );
}

async function main() {
  assertLocalDatabase();
  const prisma = new PrismaClient();
  try {
    if (MODE === 'clean') await clean(prisma);
    else await seed(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
