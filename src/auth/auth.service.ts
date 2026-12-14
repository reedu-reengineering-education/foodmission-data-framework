import {
  Injectable,
  Logger,
  HttpException,
  InternalServerErrorException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { AxiosResponse } from 'axios';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { UsersRepository } from '../users/repositories/users.repository';
import { UserProfilesService } from '../users/services/user-profiles.service';
import { KeycloakAdminService } from '../keycloak-admin/keycloak-admin.service';
import {
  EventSource,
  EventSubjectType,
  EventType,
} from '../events/event-types';
import { UserEventService } from '../events/services/user-event.service';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { userRegisteredIdempotencyKey } from './auth.constants';
import { describeError } from '../common/utils/error.utils';

/** One USER_LOGGED_IN fact per user per UTC calendar day. */
export function userLoggedInIdempotencyKey(
  userId: string,
  at: Date = new Date(),
): string {
  return `user-logged-in:${userId}:${at.toISOString().slice(0, 10)}`;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly userRepository: UsersRepository,
    private readonly userProfileService: UserProfilesService,
    private readonly keycloakAdminService: KeycloakAdminService,
    private readonly userEventService: UserEventService,
    private readonly prisma: PrismaService,
  ) {}

  private tokenEndpoint() {
    return `${process.env.KEYCLOAK_BASE_URL}/realms/${process.env.KEYCLOAK_REALM}/protocol/openid-connect/token`;
  }

  async register(dto: RegisterDto) {
    // Create user in Keycloak via admin API using KeycloakAdminService
    const createdUser = await this.keycloakAdminService.createUser({
      username: dto.username,
      email: dto.email,
      password: dto.password,
    });

    if (!createdUser || !createdUser.id) {
      throw new InternalServerErrorException(
        'Failed to get Keycloak user ID after creation',
      );
    }

    // Persist local user record; if this fails, attempt to clean up the Keycloak user
    let localUser;
    try {
      const {
        username,
        email,
        firstName,
        lastName,
        yearOfBirth,
        country,
        region,
        zip,
      } = dto;

      const userCreatePayload: any = {
        keycloakId: createdUser.id,
        username,
        email,
        firstName: firstName || '',
        lastName: lastName || '',
        preferences: {}, // or dto.preferences ?? {}
      };

      if (typeof yearOfBirth !== 'undefined' && yearOfBirth !== null) {
        userCreatePayload.yearOfBirth = yearOfBirth;
      }
      if (country) userCreatePayload.country = country;
      if (region) userCreatePayload.region = region;
      if (zip) userCreatePayload.zip = zip;

      // The local row and its USER_REGISTERED event commit together; if either
      // fails, the Keycloak user is cleaned up below and the client can retry.
      localUser = await this.prisma.$transaction(async (tx) => {
        const created = await this.userRepository.create(userCreatePayload, tx);
        await this.recordRegistration(created.id, tx);
        return created;
      });
    } catch (repoErr: any) {
      this.logger.error(
        `Local user persistence error: ${describeError(repoErr)}`,
        repoErr instanceof Error ? repoErr.stack : undefined,
      );

      // Best-effort cleanup of created Keycloak user
      if (createdUser && createdUser.id) {
        try {
          await this.keycloakAdminService.deleteUser(createdUser.id);
        } catch (cleanupErr: any) {
          this.logger.warn(
            `Failed to cleanup Keycloak user ${createdUser.id} after DB error: ${describeError(cleanupErr)}`,
          );
        }
      }

      // If repository already threw a Nest HttpException (e.g. Conflict), rethrow it so caller sees appropriate status
      if (repoErr instanceof HttpException) throw repoErr;

      // Handle common Prisma unique-constraint error explicitly if repository didn't translate it
      if (
        repoErr?.name === 'PrismaClientKnownRequestError' &&
        repoErr?.code === 'P2002'
      ) {
        const targets = repoErr?.meta?.target || [];
        const fields = Array.isArray(targets)
          ? targets.join(', ')
          : String(targets);
        this.logger.warn('Prisma unique constraint (P2002)', { fields });
        throw new ConflictException(`Unique constraint failed: ${fields}`);
      }

      // Fallback: include the original error message and a safe details object for debugging
      const shortMessage =
        repoErr?.message || 'Failed to persist local user (unknown DB error)';

      // Build a safe details object (non-sensitive)
      let details: any = {};
      try {
        details = JSON.parse(
          JSON.stringify(repoErr, Object.getOwnPropertyNames(repoErr)),
        );
      } catch {
        details = { name: repoErr?.name, message: repoErr?.message };
      }

      throw new InternalServerErrorException({
        message: `Failed to persist local user after Keycloak registration: ${shortMessage}`,
        details,
      });
    }

    return { createdUser, localUser };
  }

  /**
   * Records the one-per-user USER_REGISTERED fact the "First Step" badge rule
   * counts. `getOrCreateProfile` records the same key for users who arrive via
   * Keycloak without ever hitting this route, so whichever path creates the
   * local row first wins and the other replays.
   *
   * Runs inside the transaction that creates the local user row.
   */
  private async recordRegistration(
    userId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await this.userEventService.record(
      {
        userId,
        eventType: EventType.USER_REGISTERED,
        source: EventSource.API,
        metadata: {},
        subject: { type: EventSubjectType.USER, id: userId },
        idempotencyKey: userRegisteredIdempotencyKey(userId),
      },
      tx,
    );
  }

  /**
   * Triggers a password reset email for the user (self or admin for others).
   * @param requesterKeycloakId - The Keycloak ID of the requester
   * @param targetEmail - The email of the user to reset
   * @param requesterRoles - The roles of the requester

  /**
   * Utility for sending a reset password email if the user exists. Used by both admin and public flows, but does not handle access control or error propagation.
   * Returns true if email sent, false if user not found or sending failed.
   */
  async sendResetPasswordEmailIfExists(
    email: string,
    redirectUri?: string,
  ): Promise<boolean> {
    const user = await this.userRepository.findByEmail(email);
    if (user) {
      try {
        await this.keycloakAdminService.sendResetPasswordEmail(
          user.keycloakId,
          redirectUri,
        );
        return true;
      } catch (error) {
        this.logger.warn(
          `Failed to send reset email for user ${user.id}: ${describeError(error)}`,
        );
        return false;
      }
    }
    return false;
  }

  /**
   * Finds a user by email and optionally checks if the keycloakId matches.
   * If keycloakId is provided, returns user only if keycloakId matches, else undefined.
   * Used for both public and admin reset flows.
   */
  async findUserByEmailAndKeycloakId(email: string, keycloakId?: string) {
    const user = await this.userRepository.findByEmail(email);
    if (!user) return undefined;
    if (keycloakId && user.keycloakId !== keycloakId) return undefined;
    return user;
  }

  async triggerPasswordReset(
    requesterKeycloakId: string,
    targetEmail: string,
    requesterRoles: string[],
    redirectUri?: string,
  ): Promise<void> {
    const isAdmin =
      Array.isArray(requesterRoles) && requesterRoles.includes('admin');
    const user = isAdmin
      ? await this.userRepository.findByEmail(targetEmail)
      : await this.findUserByEmailAndKeycloakId(
          targetEmail,
          requesterKeycloakId || undefined,
        );
    if (!user) {
      if (isAdmin) {
        throw new NotFoundException('User not found');
      }
      // For public, do not leak existence
      await this.sendResetPasswordEmailIfExists(targetEmail, redirectUri);
      return;
    }
    if (!isAdmin && user.keycloakId !== requesterKeycloakId) {
      throw new HttpException('Forbidden', 403);
    }
    await this.sendResetPasswordEmailIfExists(targetEmail, redirectUri);
  }

  /**
   * Revoke a token at Keycloak (refresh or access token) using client credentials.
   * Returns true if Keycloak returned a 200 response.
   */
  async logout(
    token: string,
    tokenTypeHint?: string,
  ): Promise<{ revoked: boolean }> {
    const revokeEndpoint = `${process.env.KEYCLOAK_BASE_URL}/realms/${process.env.KEYCLOAK_REALM}/protocol/openid-connect/revoke`;

    const params = new URLSearchParams();
    params.append('token', token);
    if (tokenTypeHint) params.append('token_type_hint', tokenTypeHint);
    // Use service client credentials to authenticate revocation request
    const clientId = process.env.KEYCLOAK_CLIENT_ID;
    const clientSecret = process.env.KEYCLOAK_CLIENT_SECRET;

    if (clientId) params.append('client_id', clientId);
    if (clientSecret) params.append('client_secret', clientSecret);

    try {
      const resp: AxiosResponse = await firstValueFrom(
        this.httpService.post(revokeEndpoint, params.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        }),
      );

      // Keycloak returns 200 on success (empty body)
      return { revoked: resp.status === 200 };
    } catch (err: any) {
      this.logger.warn(`Keycloak token revoke error: ${describeError(err)}`);
      return { revoked: false };
    }
  }

  /**
   * Refresh an access token using a refresh token.
   * Returns the token response from Keycloak (access_token, refresh_token, expires_in, ...)
   */
  async refresh(refreshToken: string): Promise<any> {
    const params = new URLSearchParams();
    params.append('grant_type', 'refresh_token');
    params.append('refresh_token', refreshToken);

    // Use the client credentials corresponding to the application client where applicable.
    const clientId = process.env.KEYCLOAK_CLIENT_ID || '';
    const clientSecret = process.env.KEYCLOAK_CLIENT_SECRET || '';
    if (clientId) params.append('client_id', clientId);
    if (clientSecret) params.append('client_secret', clientSecret);

    try {
      const tokenResp = await firstValueFrom(
        this.httpService.post(this.tokenEndpoint(), params.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        }),
      );

      return tokenResp.data;
    } catch (err: any) {
      const status = err?.response?.status || 502;
      const data = err?.response?.data || {
        message: 'Failed to refresh token: ' + (err?.message || 'Unknown'),
      };
      this.logger.error('Keycloak refresh token error', data);
      throw new HttpException(data, status);
    }
  }

  async login(dto: LoginDto) {
    // Resource Owner Password Credentials Grant to Keycloak
    const params = new URLSearchParams();
    params.append('grant_type', 'password');
    params.append('client_id', process.env.KEYCLOAK_CLIENT_ID || '');

    if (process.env.KEYCLOAK_CLIENT_SECRET)
      params.append('client_secret', process.env.KEYCLOAK_CLIENT_SECRET);
    params.append('username', dto.username);
    params.append('password', dto.password);
    // request openid/profile/email scopes so Keycloak returns an access_token
    params.append('scope', 'openid profile email offline_access');

    const tokenResp = await firstValueFrom(
      this.httpService.post(this.tokenEndpoint(), params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    ).catch((err: any) => {
      const status = err?.response?.status || 502;
      const data = err?.response?.data || {
        message: 'Failed to reach Keycloak',
      };
      this.logger.error('Keycloak token endpoint error', data);
      throw new HttpException(data, status);
    });

    const tokens = tokenResp.data;
    // Fetch userinfo and ensure local user exists
    const userinfoResp = await firstValueFrom(
      this.httpService.get(
        `${process.env.KEYCLOAK_BASE_URL}/realms/${process.env.KEYCLOAK_REALM}/protocol/openid-connect/userinfo`,
        {
          headers: {
            Authorization: `Bearer ${tokens.access_token}`,
            Accept: 'application/json',
          },
        },
      ),
    ).catch((err: any) => {
      const status = err?.response?.status || 502;
      const data = err?.response?.data || {
        message: 'Failed to fetch userinfo from Keycloak',
      };
      this.logger.error('Keycloak userinfo error', data);
      throw new HttpException(data, status);
    });
    const kcUser = userinfoResp.data;

    const profile = await this.userProfileService.getOrCreateProfile({
      sub: kcUser.sub,
      email: kcUser.email,
      given_name: kcUser.given_name,
      family_name: kcUser.family_name,
    });

    // touchLastLoginAt and the USER_LOGGED_IN record must stay consistent with
    // each other, so they run in one transaction; a failure on either side
    // rolls both back rather than leaving lastLoginAt and the event ledger
    // disagreeing. This is still best-effort — a failure here never fails login.
    // Both share one `now` so the idempotency key's UTC-day slice can never
    // diverge from the lastLoginAt timestamp (e.g. a login right at midnight UTC).
    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.userRepository.touchLastLoginAt(
          profile.id,
          now,
          undefined,
          tx,
        );
        await this.userEventService.record(
          {
            userId: profile.id,
            eventType: EventType.USER_LOGGED_IN,
            source: EventSource.API,
            subject: { type: EventSubjectType.USER, id: profile.id },
            idempotencyKey: userLoggedInIdempotencyKey(profile.id, now),
          },
          tx,
        );
      });
    } catch (error) {
      this.logger.warn(
        `Failed to record login side effects for user ${profile.id}: ${describeError(error)}`,
      );
    }

    return tokens;
  }
}
