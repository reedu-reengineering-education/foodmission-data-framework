import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Roles } from 'nest-keycloak-connect';
import { ApiCrudErrorResponses } from '../../common/decorators/api-error-responses.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { DataBaseAuthGuard } from '../../common/guards/database-auth.guards';
import {
  ListNotificationsQueryDto,
  MarkAllReadDto,
  NotificationListResponseDto,
  NotificationSummaryDto,
} from '../dto/notification.dto';
import { NotificationsService } from '../services/notifications.service';

/**
 * The current user's in-app notifications. Clients poll `GET /summary` and
 * fetch the list when it changes; there is no route that creates one —
 * notifications are derived server-side from the event ledger.
 */
@ApiTags('notifications')
@Controller('notifications')
@UseGuards(ThrottlerGuard, DataBaseAuthGuard)
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get('summary')
  @Roles('user', 'admin')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Unread count and newest notification time',
    description:
      'Cheap enough to poll (e.g. every 30–60 s while the app is in the foreground). Refetch GET /notifications when unreadCount or latestCreatedAt changes.',
  })
  @ApiResponse({ status: 200, type: NotificationSummaryDto })
  @ApiCrudErrorResponses()
  async summary(
    @CurrentUser('id') userId: string,
  ): Promise<NotificationSummaryDto> {
    return this.notificationsService.getSummary(userId);
  }

  @Get()
  @Roles('user', 'admin')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'List notifications, newest first' })
  @ApiResponse({ status: 200, type: NotificationListResponseDto })
  @ApiCrudErrorResponses()
  async list(
    @CurrentUser('id') userId: string,
    @Query() query: ListNotificationsQueryDto,
  ): Promise<NotificationListResponseDto> {
    return this.notificationsService.list(userId, query);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  @Roles('user', 'admin')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Mark all notifications as read',
    description:
      'Pass upTo (the newest createdAt the user has seen) so a notification that arrived meanwhile stays unread. Returns the new summary.',
  })
  @ApiResponse({ status: 200, type: NotificationSummaryDto })
  @ApiCrudErrorResponses()
  async markAllRead(
    @CurrentUser('id') userId: string,
    @Body() dto: MarkAllReadDto,
  ): Promise<NotificationSummaryDto> {
    return this.notificationsService.markAllRead(userId, dto.upTo);
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  @Roles('user', 'admin')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Mark one notification as read',
    description: 'Idempotent. Returns the new summary.',
  })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiResponse({ status: 200, type: NotificationSummaryDto })
  @ApiCrudErrorResponses()
  async markRead(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<NotificationSummaryDto> {
    return this.notificationsService.markRead(userId, id);
  }
}
