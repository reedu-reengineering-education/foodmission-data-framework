import { Prisma } from '@prisma/client';
import { EventType } from '../events/event-types';

/**
 * Ledger events that become a notification for their user. Only outcomes
 * worth telling someone about: starts and `*_UPDATED` progress stay silent.
 * Failures are included because the deadline scheduler fails items while the
 * user is away.
 */
export const NOTIFIABLE_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  EventType.MISSION_COMPLETED,
  EventType.MISSION_FAILED,
  EventType.CHALLENGE_COMPLETED,
  EventType.CHALLENGE_FAILED,
  EventType.QUEST_COMPLETED,
  EventType.BADGE_EARNED,
  EventType.DIMENSION_LEVEL_UP,
]);

/**
 * Event metadata keys copied into `Notification.data`. An allowlist, so the
 * API contract is these keys and not whatever the ledger happens to carry
 * (`body`, `source`, `dayBucket`, …).
 */
const NOTIFICATION_DATA_KEYS = [
  'missionId',
  'missionCode',
  'challengeId',
  'challengeCode',
  'questId',
  'questCode',
  'badgeId',
  'badgeCode',
  'dimensionCode',
  'from',
  'to',
] as const;

export function buildNotificationData(
  metadata: Prisma.JsonValue,
): Prisma.JsonObject {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {};
  }
  const data: Prisma.JsonObject = {};
  for (const key of NOTIFICATION_DATA_KEYS) {
    const value = metadata[key];
    if (value !== undefined && value !== null) {
      data[key] = value;
    }
  }
  return data;
}
