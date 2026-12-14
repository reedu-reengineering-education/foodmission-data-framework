import { EventType } from '../events/event-types';
import {
  buildNotificationData,
  NOTIFIABLE_EVENT_TYPES,
} from './notification-types';

describe('notification types', () => {
  it('notifies outcomes, not starts or updates', () => {
    expect(NOTIFIABLE_EVENT_TYPES.has(EventType.QUEST_COMPLETED)).toBe(true);
    expect(NOTIFIABLE_EVENT_TYPES.has(EventType.BADGE_EARNED)).toBe(true);
    expect(NOTIFIABLE_EVENT_TYPES.has(EventType.MISSION_FAILED)).toBe(true);
    expect(NOTIFIABLE_EVENT_TYPES.has(EventType.MISSION_STARTED)).toBe(false);
    expect(NOTIFIABLE_EVENT_TYPES.has(EventType.QUEST_UPDATED)).toBe(false);
    expect(NOTIFIABLE_EVENT_TYPES.has(EventType.MEAL_LOGGED)).toBe(false);
  });

  it('copies only allowlisted metadata keys', () => {
    expect(
      buildNotificationData({
        missionId: 'm1',
        missionCode: 'M.A1.2',
        source: 'RULE_ENGINE',
        body: { progress: 100, completed: true },
        dayBucket: '2026-12-14',
        subject: { type: 'MISSION', id: 'm1' },
      }),
    ).toEqual({ missionId: 'm1', missionCode: 'M.A1.2' });
  });

  it('keeps level-up numbers, including zero', () => {
    expect(
      buildNotificationData({ dimensionCode: 'FOOD_WASTE', from: 0, to: 1 }),
    ).toEqual({ dimensionCode: 'FOOD_WASTE', from: 0, to: 1 });
  });

  it('returns an empty object for non-object metadata', () => {
    expect(buildNotificationData(null)).toEqual({});
    expect(buildNotificationData([1, 2])).toEqual({});
    expect(buildNotificationData('x')).toEqual({});
  });
});
