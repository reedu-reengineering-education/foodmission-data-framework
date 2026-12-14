import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma, UserEvent } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { buildEventMetadata, toDayBucket } from '../user-event.utils';
import {
  userEventEvaluationFailuresTotal,
  userEventsRecordFailuresTotal,
  userEventsRecordedTotal,
  userEventsReplayedTotal,
} from '../user-event.metrics';
import { RulesService } from '../../rules/rules.service';
import {
  QUEST_PROGRESS_RECOMPUTER,
  QuestProgressRecomputer,
} from '../../quests/quest-progress.types';
import {
  BADGE_RULE_EVALUATOR,
  BadgeRuleEvaluator,
} from '../../badges/badge-rules.types';
import {
  RecordUserEventInput,
  UserEventRecorder,
} from '../user-event-recorder.types';
import { describeError } from '../../common/utils/error.utils';
import { NotificationWriterService } from '../../notifications/services/notification-writer.service';

// Re-exported so existing importers keep working; the canonical home is now the
// leaf types module, which RulesService can import without closing a cycle.
export { RecordUserEventInput };

@Injectable()
export class UserEventService implements UserEventRecorder {
  private readonly logger = new Logger(UserEventService.name);

  /** `undefined` = not looked up yet, `null` = not mounted in this app. */
  private questRecomputer?: QuestProgressRecomputer | null;
  private badgeEvaluator?: BadgeRuleEvaluator | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rulesService: RulesService,
    private readonly moduleRef: ModuleRef,
    // Optional so hand-built recorders in tests need not supply it; the app
    // always has it through EventsModule.
    @Optional()
    private readonly notificationWriter?: NotificationWriterService,
  ) {}

  /**
   * Resolved lazily by token: QuestsModule depends on this module, so injecting
   * the service here would close a cycle. Absence is tolerated — lean e2e apps
   * mount EventsModule without QuestsModule.
   */
  private getQuestRecomputer(): QuestProgressRecomputer | null {
    if (this.questRecomputer === undefined) {
      try {
        this.questRecomputer = this.moduleRef.get<QuestProgressRecomputer>(
          QUEST_PROGRESS_RECOMPUTER,
          { strict: false },
        );
      } catch {
        this.questRecomputer = null;
        // Expected in lean test apps; in the full app this means quest
        // progress is never recomputed, so say so once.
        this.logger.warn(
          'Quest progress recomputer not available; quest progress will not be recomputed from events',
        );
      }
    }
    return this.questRecomputer;
  }

  /** Resolved lazily by token, for the same reason as the quest recomputer. */
  private getBadgeEvaluator(): BadgeRuleEvaluator | null {
    if (this.badgeEvaluator === undefined) {
      try {
        this.badgeEvaluator = this.moduleRef.get<BadgeRuleEvaluator>(
          BADGE_RULE_EVALUATOR,
          { strict: false },
        );
      } catch {
        this.badgeEvaluator = null;
        this.logger.warn(
          'Badge rule evaluator not available; badges will not be awarded from events',
        );
      }
    }
    return this.badgeEvaluator;
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
    tx?: Prisma.TransactionClient,
    include?: Prisma.UserEventInclude,
  ): Promise<
    | Prisma.UserEventGetPayload<{ include: Prisma.UserEventInclude }>
    | UserEvent
    | null
  > {
    const db = tx ?? this.prisma;
    return db.userEvent.findUnique({
      where: { idempotencyKey },
      include,
    });
  }

  /**
   * Records an event the caller's own write does not depend on: a failure is
   * logged and swallowed, so a ledger problem never fails the request that
   * produced the fact. Takes no transaction on purpose — inside one, a failed
   * insert aborts the caller's transaction however it is caught.
   */
  async recordBestEffort(input: RecordUserEventInput): Promise<void> {
    try {
      await this.record(input);
    } catch (error) {
      userEventsRecordFailuresTotal.inc({ event_type: input.eventType });
      this.logger.warn(
        `Failed to record ${input.eventType} for user ${input.userId}: ${describeError(error)}`,
      );
    }
  }

  async record(
    input: RecordUserEventInput,
    tx?: Prisma.TransactionClient,
  ): Promise<{ event: UserEvent; replayed: boolean }> {
    const db = tx ?? this.prisma;

    if (input.idempotencyKey) {
      const existing = await db.userEvent.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing) {
        this.countReplay(input);
        return { event: existing, replayed: true };
      }
    }

    // `dayBucket` is server-owned (overwrites any metadata value) and follows
    // the event's own time, so backdated events land on the day they happened.
    const createdAt = input.createdAt ?? new Date();
    const metadata = {
      ...buildEventMetadata(input.metadata ?? {}, input.subject),
      dayBucket: toDayBucket(createdAt),
    };

    const { event, replayed } = await this.insertOrReplay(db, tx, input, {
      userId: input.userId,
      groupId: input.groupId ?? null,
      eventType: input.eventType,
      source: input.source,
      metadata,
      idempotencyKey: input.idempotencyKey ?? null,
      createdAt,
    });
    if (replayed) {
      return { event, replayed };
    }

    userEventsRecordedTotal.inc({
      event_type: event.eventType,
      source: event.source,
    });

    // Only on a fresh write, like everything below: a replay already notified.
    await this.writeNotification(event, tx);

    if (this.shouldEvaluateDerivedProgress(event.eventType)) {
      if (tx) {
        await this.runDerivedProgressEvaluation(
          event.userId,
          event.eventType,
          tx,
        );
      } else {
        void this.runDerivedProgressEvaluation(event.userId, event.eventType);
      }
    }

    // Badges are evaluated separately and on a wider set of events: the
    // MISSION_/QUEST_ completions excluded above are exactly what several
    // badge rules count. BadgeRulesService keeps its own, narrower exclusion
    // list, so there is no filtering to do here. Inside a transaction the
    // evaluator only queues work for after the commit — it never touches tx.
    if (tx) {
      await this.runBadgeEvaluation(event, true);
    } else {
      void this.runBadgeEvaluation(event, false);
    }

    // Only on a fresh write. A replayed event means some earlier call already
    // recomputed for it, so the completion is counted exactly once.
    this.getQuestRecomputer()?.onCompletionEvent({
      userId: event.userId,
      eventId: event.id,
      eventType: event.eventType,
    });

    return { event, replayed: false };
  }

  /**
   * Inserts the event, or returns the existing row when a concurrent writer
   * won the idempotency-key race (P2002). Inside a transaction a failed INSERT
   * aborts the whole transaction, so the insert runs under a savepoint that is
   * rolled back before the lookup; otherwise the lookup itself would fail with
   * "current transaction is aborted" and the caller's write would be lost.
   */
  private async insertOrReplay(
    db: Prisma.TransactionClient | PrismaService,
    tx: Prisma.TransactionClient | undefined,
    input: RecordUserEventInput,
    data: Prisma.UserEventUncheckedCreateInput,
  ): Promise<{ event: UserEvent; replayed: boolean }> {
    // Only keyed events can collide, so only they pay for the savepoint.
    const savepoint = tx && input.idempotencyKey ? tx : undefined;
    if (savepoint) {
      await savepoint.$executeRaw`SAVEPOINT user_event_insert`;
    }
    try {
      const event = await db.userEvent.create({ data });
      if (savepoint) {
        await savepoint.$executeRaw`RELEASE SAVEPOINT user_event_insert`;
      }
      return { event, replayed: false };
    } catch (error) {
      if (
        !input.idempotencyKey ||
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2002'
      ) {
        throw error;
      }
      if (savepoint) {
        await savepoint.$executeRaw`ROLLBACK TO SAVEPOINT user_event_insert`;
      }
      const existing = await db.userEvent.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (!existing) {
        throw error;
      }
      this.countReplay(input);
      return { event: existing, replayed: true };
    }
  }

  /**
   * Inside a transaction the notification commits or rolls back with the
   * event, and an error propagates: the transaction is aborted by then anyway.
   * Without one the event is already stored, so a failure is logged and
   * swallowed — throwing would make the caller retry into a replay, which
   * never notifies.
   */
  private async writeNotification(
    event: UserEvent,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (!this.notificationWriter) {
      return;
    }
    if (tx) {
      await this.notificationWriter.createForEvent(event, tx);
      return;
    }
    try {
      await this.notificationWriter.createForEvent(event);
    } catch (error) {
      userEventEvaluationFailuresTotal.inc({
        stage: 'notifications',
        event_type: event.eventType,
      });
      this.logger.error(
        `Notification write failed for ${event.eventType} and user ${event.userId}`,
        error instanceof Error ? error.stack : error,
      );
    }
  }

  private async runDerivedProgressEvaluation(
    userId: string,
    eventType: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    try {
      await this.rulesService.evaluateUserEvent(userId, eventType, tx);
    } catch (error) {
      userEventEvaluationFailuresTotal.inc({
        stage: 'rules',
        event_type: eventType,
      });
      this.logger.error(
        `Derived progress evaluation failed for ${eventType} and user ${userId}`,
        error instanceof Error ? error.stack : error,
      );
    }
  }

  private async runBadgeEvaluation(
    event: { id: string; userId: string; eventType: string },
    afterCommit: boolean,
  ): Promise<void> {
    try {
      await this.getBadgeEvaluator()?.evaluateUserEvent(
        { userId: event.userId, eventType: event.eventType, eventId: event.id },
        { afterCommit },
      );
    } catch (error) {
      userEventEvaluationFailuresTotal.inc({
        stage: 'badges',
        event_type: event.eventType,
      });
      this.logger.error(
        `Badge evaluation failed for ${event.eventType} and user ${event.userId}`,
        error instanceof Error ? error.stack : error,
      );
    }
  }

  private countReplay(input: RecordUserEventInput): void {
    userEventsReplayedTotal.inc({
      event_type: input.eventType,
      source: input.source,
    });
  }

  private shouldEvaluateDerivedProgress(eventType: string): boolean {
    return !this.shouldIgnoreDerivedProgressEvent(eventType);
  }

  private shouldIgnoreDerivedProgressEvent(eventType: string): boolean {
    return (
      eventType.startsWith('MISSION_') ||
      eventType.startsWith('CHALLENGE_') ||
      eventType.startsWith('QUEST_') ||
      eventType.startsWith('WALLET_') ||
      eventType.startsWith('BADGE_') ||
      eventType.startsWith('PROGRESS_INDICATOR_')
    );
  }
}
