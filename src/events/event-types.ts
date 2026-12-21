/**
 * Event catalog for the append-only `user_events` ledger.
 *
 * ## Domains
 * - **Account** — session / onboarding / groups (`USER_LOGGED_IN`, `ONBOARDING_COMPLETED`, `USER_GROUP_*`)
 * - **App** — session-level app facts (`APP_SESSION_OPENED`, `APP_SESSION_ENDED`)
 * - **Wallet** — points / XP / admin adjustments (`WALLET_*`)
 * - **Progress** — mission / challenge / quest completion
 * - **Achievements** — badges and progress indicators
 * - **Behavioural** — evidence missions/challenges can count
 *   (`MEAL_*`, `SWAP_*`, `SHOPPING_*`, `PROCESSING_*`, `PACKAGING_*`,
 *   `FOOD_WASTE_*`, `NUTRITION_*`, `LEARNING_*`)
 *
 * Naming: `DOMAIN[_ENTITY]_ACTION` (SCREAMING_SNAKE), past tense for completed facts.
 *
 * ## Recording (`UserEventService.record`)
 * | Field | Rule |
 * |-------|------|
 * | `eventType` | Use `EventType.*` — encodes *what* happened. |
 * | `source` | Use `EventSource.*` — producing feature/channel. |
 * | `subject` | Primary entity; merged into `metadata.subject`. Prefer `EventSubjectType.*`. |
 * | `metadata` | Context only (ids, amounts, tags). Do not encode the event kind here. |
 * | `idempotencyKey` | Stable unique key when retries must not double-write. |
 * | `groupId` | Optional group scope. |
 *
 * ## Metadata shapes by family
 * - **Meal** — `{ mealLogId?, mealId?, mealType?, flags?, flagSource?, tags? }`.
 *   Per-meal facts (`MEAL_VEGAN`, `MEAL_MEAT_FREE`, `NUTRITION_WHOLEGRAIN_CHOSEN`,
 *   `FOOD_WASTE_FULL_PLATE_SAVED`, …) come from `POST /meal-logs`, which takes
 *   them as {@link MEAL_FLAG_EVENT_TYPES} values and, for a log with a `mealId`,
 *   also derives some from the meal's NEVO / OpenFoodFacts items.
 *   `flagSource` says who asserted the fact: `user`, `derived` or `both`.
 * - **Swap** — `{ from, to, productId? }` (type already names the swap)
 * - **Shopping / processing / packaging** — `{ productId?, barcode?, score? }`
 * - **Double label** (`SHOPPING_DOUBLE_LABEL_CHOSEN`) — `{ productId, labels }`:
 *   one product carrying ≥2 different sustainability labels, `labels` naming
 *   each (e.g. `["EU_ORGANIC", "FAIRTRADE"]`).
 * - **NOVA category comparison** — `{ category, productIds }`: one event per
 *   comparison of NOVA classes across ≥3 products of the same food category.
 * - **NOVA vs score comparison** — `{ productId, comparedWith }`: one product's
 *   NOVA class compared with its `GREEN_SCORE` or `NUTRI_SCORE`.
 * - **All scores comparison** — `{ productId }`: one product's NOVA class,
 *   Nutri-Score and Green-Score compared together.
 * - **Packaging comparison** — `{ category, productIds }`: one event per
 *   comparison of packaging materials across ≥3 similar products.
 * - **High-fibre meal** — `{ mealType }` (`BREAKFAST` | `LUNCH` | `DINNER` | …,
 *   same values as meal logs' `typeOfMeal`).
 * - **Learning** — `{ contentId?, contentType? }`. Recipe views come from
 *   `GET /recipes/:id` as `LEARNING_RECIPE_EXPLORED` with `{ recipeId }`.
 * - **Survey** — `{ surveyId, responseId }` on `SURVEY_COMPLETED`, recorded by
 *   `POST /surveys/:id/responses`.
 * - **Shopping list** — `{ shoppingListId }` on `SHOPPING_LIST_CREATED`
 * - **Wallet** — `{ currency, amount, reason }`
 * - **Progress indicator** — `{ actionCode, wheels: [{ kind, delta, level,
 *   accumulatedValue, targetValue, stagesCompleted }] }`
 * - **Foody** — `{ itemId, itemCode, type, cost? }` (purchase debits POINTS)
 * - **Onboarding** — `{ segment }`
 * - **App session** — `{ sessionId, platform?, appVersion?, durationSeconds? }`.
 *   Client-submittable via `POST /events` (allowlisted). `sessionId` is required;
 *   the server builds idempotency `{eventType}:{userId}:{sessionId}` (do not use
 *   timestamps — retries must reuse a stable key). Subject is usually `USER`.
 * - **Group membership** — `{ groupId }` (+ `groupId` column when scoped)
 * - **Mission / challenge link** — optional `{ missionId? }` / `{ challengeId? }`
 *   on behavioural events; emit STARTED / UPDATED / COMPLETED / FAILED on real
 *   progress transitions (do not double-count the same action). `*_UPDATED`
 *   fires on every change of progress/completed after start and carries no
 *   idempotency key, since values can repeat. `*_FAILED` fires once,
 *   when the rule window ends without the target, the rule's `fail` condition
 *   holds, or the user gives up. A failed item changes only through a restart
 *   (`*_RESTARTED`), which begins a new attempt from progress 0.
 *
 * ## Subject
 * Stored under `metadata.subject` as `{ type, id? }`. Known types: {@link EventSubjectType}.
 */

/** What happened — shared across app features. */
export const EventType = {
  // ==========================================
  // ACCOUNT
  // ==========================================
  USER_REGISTERED: 'USER_REGISTERED',
  USER_LOGGED_IN: 'USER_LOGGED_IN',
  ONBOARDING_COMPLETED: 'ONBOARDING_COMPLETED',
  USER_GROUP_JOINED: 'USER_GROUP_JOINED',
  USER_GROUP_LEFT: 'USER_GROUP_LEFT',

  // ==========================================
  // APP
  // ==========================================
  APP_SESSION_OPENED: 'APP_SESSION_OPENED',
  APP_SESSION_ENDED: 'APP_SESSION_ENDED',

  // ==========================================
  // WALLET
  // ==========================================
  WALLET_POINTS_AWARDED: 'WALLET_POINTS_AWARDED',
  WALLET_XP_AWARDED: 'WALLET_XP_AWARDED',
  WALLET_MANUAL_ADJUSTMENT: 'WALLET_MANUAL_ADJUSTMENT',

  // ==========================================
  // PROGRESS (missions, challenges, quests)
  // ==========================================
  MISSION_STARTED: 'MISSION_STARTED',
  MISSION_UPDATED: 'MISSION_UPDATED',
  MISSION_COMPLETED: 'MISSION_COMPLETED',
  MISSION_FAILED: 'MISSION_FAILED',
  MISSION_RESTARTED: 'MISSION_RESTARTED',
  CHALLENGE_STARTED: 'CHALLENGE_STARTED',
  CHALLENGE_UPDATED: 'CHALLENGE_UPDATED',
  CHALLENGE_COMPLETED: 'CHALLENGE_COMPLETED',
  CHALLENGE_FAILED: 'CHALLENGE_FAILED',
  CHALLENGE_RESTARTED: 'CHALLENGE_RESTARTED',
  QUEST_STARTED: 'QUEST_STARTED',
  QUEST_UPDATED: 'QUEST_UPDATED',
  QUEST_COMPLETED: 'QUEST_COMPLETED',

  // ==========================================
  // ACHIEVEMENTS
  // ==========================================
  BADGE_EARNED: 'BADGE_EARNED',
  PROGRESS_INDICATOR_UPDATED: 'PROGRESS_INDICATOR_UPDATED',
  DIMENSION_LEVEL_UP: 'DIMENSION_LEVEL_UP',

  // ==========================================
  // PERSONALIZATION (Foody cosmetics)
  // ==========================================
  FOODY_ITEM_PURCHASED: 'FOODY_ITEM_PURCHASED',
  FOODY_ITEM_EQUIPPED: 'FOODY_ITEM_EQUIPPED',
  FOODY_ITEM_UNEQUIPPED: 'FOODY_ITEM_UNEQUIPPED',

  // ==========================================
  // 1. MEAL & DIET PATTERNS
  // ==========================================
  MEAL_LOGGED: 'MEAL_LOGGED',
  MEAL_MEAT_CONSUMED: 'MEAL_MEAT_CONSUMED',
  MEAL_MEAT_FREE: 'MEAL_MEAT_FREE',
  MEAL_LEGUME_CONSUMED: 'MEAL_LEGUME_CONSUMED',
  MEAL_PLANT_PROTEIN_CONSUMED: 'MEAL_PLANT_PROTEIN_CONSUMED',
  MEAL_VEGAN: 'MEAL_VEGAN',
  MEAL_VEGETARIAN_DAY: 'MEAL_VEGETARIAN_DAY',
  MEAL_VEGAN_DAY: 'MEAL_VEGAN_DAY',
  MEAL_ALTERNATIVE_STAPLE: 'MEAL_ALTERNATIVE_STAPLE',
  MEAL_ANCIENT_GRAIN: 'MEAL_ANCIENT_GRAIN',
  MEAL_SUSTAINABLE_PLATE: 'MEAL_SUSTAINABLE_PLATE',
  MEAL_SEASONAL_PRODUCE: 'MEAL_SEASONAL_PRODUCE',
  MEAL_LOCAL_PRODUCE: 'MEAL_LOCAL_PRODUCE',
  MEAL_CERTIFIED_PRODUCT: 'MEAL_CERTIFIED_PRODUCT',

  // ==========================================
  // 2. SUBSTITUTIONS & SWAPS
  // ==========================================
  SWAP_BEEF_TO_PORK: 'SWAP_BEEF_TO_PORK',
  SWAP_BEEF_TO_CHICKEN: 'SWAP_BEEF_TO_CHICKEN',
  SWAP_BEEF_TO_LEGUMES: 'SWAP_BEEF_TO_LEGUMES',
  SWAP_PORK_TO_CHICKEN: 'SWAP_PORK_TO_CHICKEN',
  SWAP_PORK_TO_LEGUMES: 'SWAP_PORK_TO_LEGUMES',
  SWAP_CHICKEN_TO_LEGUMES: 'SWAP_CHICKEN_TO_LEGUMES',
  SWAP_SUGARY_DRINK_TO_WATER: 'SWAP_SUGARY_DRINK_TO_WATER',
  SWAP_SNACK_TO_FRUIT_NUTS: 'SWAP_SNACK_TO_FRUIT_NUTS',
  SWAP_SUGARY_CEREAL_TO_OATS: 'SWAP_SUGARY_CEREAL_TO_OATS',
  SWAP_READY_MEAL_TO_HOMECOOKED: 'SWAP_READY_MEAL_TO_HOMECOOKED',
  SWAP_PROCESSED_MEAT_TO_LEGUMES: 'SWAP_PROCESSED_MEAT_TO_LEGUMES',

  // ==========================================
  // 3. PRODUCT ORIGIN & SHOPPING
  // ==========================================
  SHOPPING_ORIGIN_CHECKED: 'SHOPPING_ORIGIN_CHECKED',
  SHOPPING_LOCAL_CHOSEN: 'SHOPPING_LOCAL_CHOSEN',
  SHOPPING_SEASONAL_CHOSEN: 'SHOPPING_SEASONAL_CHOSEN',
  SHOPPING_CERTIFICATION_CHOSEN: 'SHOPPING_CERTIFICATION_CHOSEN',
  SHOPPING_DOUBLE_LABEL_CHOSEN: 'SHOPPING_DOUBLE_LABEL_CHOSEN',
  SHOPPING_PACKAGING_INFO_CHECKED: 'SHOPPING_PACKAGING_INFO_CHECKED',
  SHOPPING_MULTICRITERIA_PURCHASE: 'SHOPPING_MULTICRITERIA_PURCHASE',
  SHOPPING_LIST_CREATED: 'SHOPPING_LIST_CREATED',

  // ==========================================
  // 4. FOOD PROCESSING & SCORES
  // ==========================================
  PROCESSING_NOVA_CHECKED: 'PROCESSING_NOVA_CHECKED',
  PROCESSING_INGREDIENTS_REVIEWED: 'PROCESSING_INGREDIENTS_REVIEWED',
  PROCESSING_GREENSCORE_CHECKED: 'PROCESSING_GREENSCORE_CHECKED',
  PROCESSING_INDICATORS_COMPARED: 'PROCESSING_INDICATORS_COMPARED',
  PROCESSING_PRODUCTION_METHOD_CHECKED: 'PROCESSING_PRODUCTION_METHOD_CHECKED',
  PROCESSING_NOVA_CATEGORY_COMPARED: 'PROCESSING_NOVA_CATEGORY_COMPARED',
  PROCESSING_NOVA_SCORE_COMPARED: 'PROCESSING_NOVA_SCORE_COMPARED',
  PROCESSING_ALL_SCORES_COMPARED: 'PROCESSING_ALL_SCORES_COMPARED',

  // ==========================================
  // 5. PACKAGING & CIRCULARITY
  // ==========================================
  PACKAGING_MATERIAL_OBSERVED: 'PACKAGING_MATERIAL_OBSERVED',
  PACKAGING_RECYCLING_LABEL_READ: 'PACKAGING_RECYCLING_LABEL_READ',
  PACKAGING_REUSABLE_SPOT_CHOSEN: 'PACKAGING_REUSABLE_SPOT_CHOSEN',
  PACKAGING_RECYCLABILITY_EVALUATED: 'PACKAGING_RECYCLABILITY_EVALUATED',
  PACKAGING_COMPARISON_MADE: 'PACKAGING_COMPARISON_MADE',
  PACKAGING_SMART_OBSERVED: 'PACKAGING_SMART_OBSERVED',
  PACKAGING_TRADE_OFF_REFLECTED: 'PACKAGING_TRADE_OFF_REFLECTED',

  // ==========================================
  // 6. FOOD WASTE PREVENTION
  // ==========================================
  FOOD_WASTE_HALF_PLATE_SAVED: 'FOOD_WASTE_HALF_PLATE_SAVED',
  FOOD_WASTE_FULL_PLATE_SAVED: 'FOOD_WASTE_FULL_PLATE_SAVED',
  FOOD_WASTE_EXPIRED_CONSUMED: 'FOOD_WASTE_EXPIRED_CONSUMED',
  FOOD_WASTE_STORAGE_INSTRUCTIONS_READ: 'FOOD_WASTE_STORAGE_INSTRUCTIONS_READ',
  FOOD_WASTE_MEAL_PLANNED: 'FOOD_WASTE_MEAL_PLANNED',
  FOOD_WASTE_FRIDGE_PANTRY_CHECKED: 'FOOD_WASTE_FRIDGE_PANTRY_CHECKED',
  FOOD_WASTE_FIFO_ORGANIZED: 'FOOD_WASTE_FIFO_ORGANIZED',
  FOOD_WASTE_LOGGED: 'FOOD_WASTE_LOGGED',

  // ==========================================
  // 7. NUTRITION & HEALTH
  // ==========================================
  NUTRITION_PROTEIN_INCLUDED: 'NUTRITION_PROTEIN_INCLUDED',
  NUTRITION_FRUIT_VEG_SERVING_ADDED: 'NUTRITION_FRUIT_VEG_SERVING_ADDED',
  NUTRITION_WHOLEGRAIN_CHOSEN: 'NUTRITION_WHOLEGRAIN_CHOSEN',
  NUTRITION_HIGH_FIBRE_MEAL: 'NUTRITION_HIGH_FIBRE_MEAL',
  NUTRITION_SALT_FREE_TABLE: 'NUTRITION_SALT_FREE_TABLE',
  NUTRITION_HEALTHY_FAT_CHOSEN: 'NUTRITION_HEALTHY_FAT_CHOSEN',
  NUTRITION_PROTEIN_VARIETY_LOGGED: 'NUTRITION_PROTEIN_VARIETY_LOGGED',
  NUTRITION_RAINBOW_COLOURS_LOGGED: 'NUTRITION_RAINBOW_COLOURS_LOGGED',
  NUTRITION_ADDED_SUGAR_AVOIDED: 'NUTRITION_ADDED_SUGAR_AVOIDED',
  NUTRITION_PLANT_DIVERSITY_COUNT: 'NUTRITION_PLANT_DIVERSITY_COUNT',

  // ==========================================
  // 8. LEARNING
  // ==========================================
  LEARNING_FACT_VIEWED: 'LEARNING_FACT_VIEWED',
  LEARNING_FACT_READ: 'LEARNING_FACT_READ',
  LEARNING_FOOTPRINT_COMPARED: 'LEARNING_FOOTPRINT_COMPARED',
  LEARNING_RECIPE_EXPLORED: 'LEARNING_RECIPE_EXPLORED',
  LEARNING_RECIPE_SHARED: 'LEARNING_RECIPE_SHARED',
  QUIZ_ANSWERED: 'QUIZ_ANSWERED',
  QUIZ_UPDATED: 'QUIZ_UPDATED',

  // ==========================================
  // 9. SURVEYS
  // ==========================================
  SURVEY_COMPLETED: 'SURVEY_COMPLETED',
} as const;

export type EventTypeValue = (typeof EventType)[keyof typeof EventType];

/**
 * All event types an authenticated client may POST to `POST /events`.
 *
 * Includes app session events and all observational/behavioural events a user
 * may self-report. Trust-sensitive types (wallet, progress completions,
 * achievements, account events) are intentionally excluded — those remain
 * server-derived from domain mutations only.
 *
 * Session events (APP_SESSION_*) should include `metadata.sessionId` so the
 * server can build a stable idempotency key. Behavioural events may supply an
 * optional `idempotencyKey` directly.
 */
export const CLIENT_RECORDABLE_EVENT_TYPES = [
  // App session
  EventType.APP_SESSION_OPENED,
  EventType.APP_SESSION_ENDED,
  // Meal & diet patterns
  EventType.MEAL_MEAT_CONSUMED,
  EventType.MEAL_MEAT_FREE,
  EventType.MEAL_LEGUME_CONSUMED,
  EventType.MEAL_PLANT_PROTEIN_CONSUMED,
  EventType.MEAL_VEGAN,
  EventType.MEAL_VEGETARIAN_DAY,
  EventType.MEAL_VEGAN_DAY,
  EventType.MEAL_ALTERNATIVE_STAPLE,
  EventType.MEAL_ANCIENT_GRAIN,
  EventType.MEAL_SUSTAINABLE_PLATE,
  EventType.MEAL_SEASONAL_PRODUCE,
  EventType.MEAL_LOCAL_PRODUCE,
  EventType.MEAL_CERTIFIED_PRODUCT,
  // Substitutions & swaps
  EventType.SWAP_BEEF_TO_PORK,
  EventType.SWAP_BEEF_TO_CHICKEN,
  EventType.SWAP_BEEF_TO_LEGUMES,
  EventType.SWAP_PORK_TO_CHICKEN,
  EventType.SWAP_PORK_TO_LEGUMES,
  EventType.SWAP_CHICKEN_TO_LEGUMES,
  EventType.SWAP_SUGARY_DRINK_TO_WATER,
  EventType.SWAP_SNACK_TO_FRUIT_NUTS,
  EventType.SWAP_SUGARY_CEREAL_TO_OATS,
  EventType.SWAP_READY_MEAL_TO_HOMECOOKED,
  EventType.SWAP_PROCESSED_MEAT_TO_LEGUMES,
  // Product origin & shopping
  EventType.SHOPPING_ORIGIN_CHECKED,
  EventType.SHOPPING_LOCAL_CHOSEN,
  EventType.SHOPPING_SEASONAL_CHOSEN,
  EventType.SHOPPING_CERTIFICATION_CHOSEN,
  EventType.SHOPPING_DOUBLE_LABEL_CHOSEN,
  EventType.SHOPPING_PACKAGING_INFO_CHECKED,
  EventType.SHOPPING_MULTICRITERIA_PURCHASE,
  // Food processing & scores
  EventType.PROCESSING_NOVA_CHECKED,
  EventType.PROCESSING_INGREDIENTS_REVIEWED,
  EventType.PROCESSING_GREENSCORE_CHECKED,
  EventType.PROCESSING_INDICATORS_COMPARED,
  EventType.PROCESSING_PRODUCTION_METHOD_CHECKED,
  EventType.PROCESSING_NOVA_CATEGORY_COMPARED,
  EventType.PROCESSING_NOVA_SCORE_COMPARED,
  EventType.PROCESSING_ALL_SCORES_COMPARED,
  // Packaging & circularity
  EventType.PACKAGING_MATERIAL_OBSERVED,
  EventType.PACKAGING_RECYCLING_LABEL_READ,
  EventType.PACKAGING_REUSABLE_SPOT_CHOSEN,
  EventType.PACKAGING_RECYCLABILITY_EVALUATED,
  EventType.PACKAGING_COMPARISON_MADE,
  EventType.PACKAGING_SMART_OBSERVED,
  EventType.PACKAGING_TRADE_OFF_REFLECTED,
  // Food waste prevention
  EventType.FOOD_WASTE_HALF_PLATE_SAVED,
  EventType.FOOD_WASTE_FULL_PLATE_SAVED,
  EventType.FOOD_WASTE_EXPIRED_CONSUMED,
  EventType.FOOD_WASTE_STORAGE_INSTRUCTIONS_READ,
  EventType.FOOD_WASTE_MEAL_PLANNED,
  EventType.FOOD_WASTE_FRIDGE_PANTRY_CHECKED,
  EventType.FOOD_WASTE_FIFO_ORGANIZED,
  EventType.FOOD_WASTE_LOGGED,
  // Nutrition & health
  EventType.NUTRITION_PROTEIN_INCLUDED,
  EventType.NUTRITION_FRUIT_VEG_SERVING_ADDED,
  EventType.NUTRITION_WHOLEGRAIN_CHOSEN,
  EventType.NUTRITION_HIGH_FIBRE_MEAL,
  EventType.NUTRITION_SALT_FREE_TABLE,
  EventType.NUTRITION_HEALTHY_FAT_CHOSEN,
  EventType.NUTRITION_PROTEIN_VARIETY_LOGGED,
  EventType.NUTRITION_RAINBOW_COLOURS_LOGGED,
  EventType.NUTRITION_ADDED_SUGAR_AVOIDED,
  EventType.NUTRITION_PLANT_DIVERSITY_COUNT,
  // Learning
  EventType.LEARNING_FOOTPRINT_COMPARED,
  // Not LEARNING_RECIPE_EXPLORED: `GET /recipes/:id` records it server-side,
  // and the CHEF badge counts it, so a client must not be able to mint it.
  EventType.LEARNING_RECIPE_SHARED,
] as const;

export type ClientRecordableEventType =
  (typeof CLIENT_RECORDABLE_EVENT_TYPES)[number];

/**
 * Per-meal diet, nutrition and food waste facts a client may report as
 * `flags` on `POST /meal-logs`.
 *
 * The wire value *is* the event type, so the meal log stores exactly what the
 * ledger records and there is no second vocabulary to keep in sync.
 * `MEAL_LOGGED` is excluded: the route records it for every log.
 * `NUTRITION_PROTEIN_VARIETY_LOGGED` / `NUTRITION_PLANT_DIVERSITY_COUNT` are
 * excluded: their rules need per-food metadata (`proteinSource`,
 * `genericFoodId`) a flag cannot carry.
 */
export const MEAL_FLAG_EVENT_TYPES = [
  EventType.MEAL_MEAT_CONSUMED,
  EventType.MEAL_MEAT_FREE,
  EventType.MEAL_VEGAN,
  EventType.MEAL_LEGUME_CONSUMED,
  EventType.MEAL_PLANT_PROTEIN_CONSUMED,
  EventType.MEAL_ALTERNATIVE_STAPLE,
  EventType.MEAL_ANCIENT_GRAIN,
  EventType.MEAL_SUSTAINABLE_PLATE,
  EventType.MEAL_SEASONAL_PRODUCE,
  EventType.MEAL_LOCAL_PRODUCE,
  EventType.MEAL_CERTIFIED_PRODUCT,
  EventType.NUTRITION_PROTEIN_INCLUDED,
  EventType.NUTRITION_FRUIT_VEG_SERVING_ADDED,
  EventType.NUTRITION_WHOLEGRAIN_CHOSEN,
  EventType.NUTRITION_HIGH_FIBRE_MEAL,
  EventType.NUTRITION_SALT_FREE_TABLE,
  EventType.NUTRITION_HEALTHY_FAT_CHOSEN,
  EventType.NUTRITION_RAINBOW_COLOURS_LOGGED,
  EventType.NUTRITION_ADDED_SUGAR_AVOIDED,
  EventType.FOOD_WASTE_HALF_PLATE_SAVED,
  EventType.FOOD_WASTE_FULL_PLATE_SAVED,
  EventType.FOOD_WASTE_EXPIRED_CONSUMED,
] as const;

export type MealFlagEventType = (typeof MEAL_FLAG_EVENT_TYPES)[number];

/** Substitutions a client may report as `swaps` on `POST /meal-logs`. */
export const MEAL_SWAP_EVENT_TYPES = [
  EventType.SWAP_BEEF_TO_PORK,
  EventType.SWAP_BEEF_TO_CHICKEN,
  EventType.SWAP_BEEF_TO_LEGUMES,
  EventType.SWAP_PORK_TO_CHICKEN,
  EventType.SWAP_PORK_TO_LEGUMES,
  EventType.SWAP_CHICKEN_TO_LEGUMES,
  EventType.SWAP_SUGARY_DRINK_TO_WATER,
  EventType.SWAP_SNACK_TO_FRUIT_NUTS,
  EventType.SWAP_SUGARY_CEREAL_TO_OATS,
  EventType.SWAP_READY_MEAL_TO_HOMECOOKED,
  EventType.SWAP_PROCESSED_MEAT_TO_LEGUMES,
] as const;

export type MealSwapEventType = (typeof MEAL_SWAP_EVENT_TYPES)[number];

/** App session event types — require `metadata.sessionId` (UUID) so the server
 * can build a stable idempotency key (see `buildClientEventIdempotencyKey`). */
export const APP_SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  EventType.APP_SESSION_OPENED,
  EventType.APP_SESSION_ENDED,
]);

export function isAppSessionEventType(eventType: string): boolean {
  return APP_SESSION_EVENT_TYPES.has(eventType);
}

/**
 * Who produced the event (service / channel).
 * Prefer matching the feature that observed the action, not the consumer
 * (e.g. meal log → `MEAL_LOG`, even if a mission later counts it).
 */
export const EventSource = {
  API: 'api',
  APP: 'app',
  ONBOARDING: 'onboarding',
  WALLET: 'wallet',
  SEED: 'seed',
  MEAL_LOG: 'meal_log',
  PANTRY: 'pantry',
  FOOD_WASTE: 'food_waste',
  SHOPPING_LIST: 'shopping_list',
  LEARNING: 'learning',
  GAME: 'game',
  FOODY: 'foody',
  QUEST: 'quest',
  MISSION: 'mission',
  CHALLENGE: 'challenge',
  GROUP: 'group',
  QUICK_ACTION: 'quick_action',
  SURVEY: 'survey',
  RECIPE: 'recipe',
} as const;

export type EventSourceValue = (typeof EventSource)[keyof typeof EventSource];

/**
 * Known `metadata.subject.type` values for the primary entity the event is about.
 * Free-form strings are allowed for forward compatibility; prefer these when possible.
 */
export const EventSubjectType = {
  USER: 'USER',
  APP: 'APP',
  MEAL: 'MEAL',
  PRODUCT: 'PRODUCT',
  MISSION: 'MISSION',
  CHALLENGE: 'CHALLENGE',
  QUEST: 'QUEST',
  BADGE: 'BADGE',
  FOODY_ITEM: 'FOODY_ITEM',
  CONTENT: 'CONTENT',
  RECIPE: 'RECIPE',
  SURVEY: 'SURVEY',
  SHOPPING_LIST: 'SHOPPING_LIST',
  GROUP: 'GROUP',
  SEED: 'SEED',
} as const;

export type EventSubjectTypeValue =
  (typeof EventSubjectType)[keyof typeof EventSubjectType];

/** Primary entity reference merged into `metadata.subject` by `buildEventMetadata`. */
export interface EventSubject {
  type: EventSubjectTypeValue | (string & {});
  id?: string | null;
}
