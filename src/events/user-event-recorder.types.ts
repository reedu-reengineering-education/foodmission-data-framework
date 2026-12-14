import { Prisma, UserEvent } from '@prisma/client';
import { EventSourceValue, EventSubject, EventTypeValue } from './event-types';

/**
 * Leaf module: contract and DI token for writing to the UserEvent ledger.
 *
 * `RulesService` needs to record events, but `UserEventService` imports
 * `RulesService` (it drives rule evaluation post-write). Importing the
 * implementation back would close a file-level cycle, so consumers depend on
 * this file, which imports nothing of ours but `event-types`.
 */
export interface RecordUserEventInput {
  userId: string;
  eventType: EventTypeValue;
  source: EventSourceValue;
  metadata?: Record<string, unknown>;
  groupId?: string | null;
  idempotencyKey?: string | null;
  subject?: EventSubject;
  /** When the event happened; defaults to now. */
  createdAt?: Date;
  /**
   * Set to false when the outcome is only true once a later write of the
   * caller's succeeds (a badge counts as earned only after it is paid). The
   * caller then calls `NotificationWriterService.notifyForEvent` itself after
   * that write. Defaults to true; ignored for types that never notify.
   */
  notify?: boolean;
}

export interface UserEventRecorder {
  record(
    input: RecordUserEventInput,
    tx?: Prisma.TransactionClient,
  ): Promise<{ event: UserEvent; replayed: boolean }>;
}

export const USER_EVENT_RECORDER = Symbol('USER_EVENT_RECORDER');
