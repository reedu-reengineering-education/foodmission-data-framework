import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDate,
  IsInt,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { TransformBooleanString } from '../../common/decorators/transformers';

export class NotificationDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    description:
      'What happened. For ledger-derived notifications this is the event type: MISSION_COMPLETED, MISSION_FAILED, CHALLENGE_COMPLETED, CHALLENGE_FAILED, QUEST_COMPLETED, BADGE_EARNED or DIMENSION_LEVEL_UP.',
    example: 'QUEST_COMPLETED',
  })
  type: string;

  @ApiProperty({
    description:
      'Ids and codes to render from; no prose, the client translates. Keys by type: missionId/missionCode, challengeId/challengeCode, questId/questCode, badgeId/badgeCode, dimensionCode/from/to. MISSION_COMPLETED, CHALLENGE_COMPLETED, QUEST_COMPLETED and BADGE_EARNED also carry reward: { xp, points } when the item pays any (missing amounts are 0); without a reward the key is absent.',
    example: {
      questId: 'b2c1…',
      questCode: 'QUEST_PLANT_POWER',
      reward: { xp: 50, points: 10 },
    },
    type: 'object',
    additionalProperties: true,
  })
  data: Record<string, unknown>;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty({ nullable: true, type: Date })
  readAt: Date | null;
}

export class NotificationListResponseDto {
  @ApiProperty({ type: [NotificationDto] })
  data: NotificationDto[];

  @ApiProperty()
  total: number;

  @ApiProperty()
  page: number;

  @ApiProperty()
  limit: number;

  @ApiProperty()
  totalPages: number;
}

export class NotificationSummaryDto {
  @ApiProperty({ example: 3 })
  unreadCount: number;

  @ApiProperty({
    nullable: true,
    type: Date,
    description:
      'createdAt of the newest notification, read or not. Refetch the list when this or unreadCount changes.',
  })
  latestCreatedAt: Date | null;
}

export class ListNotificationsQueryDto {
  @ApiPropertyOptional({ description: 'Page number', default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  page: number = 1;

  @ApiPropertyOptional({
    description: 'Items per page',
    default: 20,
    maximum: 100,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit: number = 20;

  @ApiPropertyOptional({
    description: 'Only unread notifications',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  @TransformBooleanString()
  unreadOnly?: boolean;
}

export class MarkAllReadDto {
  @ApiPropertyOptional({
    description:
      'Mark only notifications created at or before this time — pass the newest createdAt the user has seen, so one arriving meanwhile stays unread. Defaults to now.',
    example: '2026-12-14T10:00:00.000Z',
  })
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  upTo?: Date;
}
