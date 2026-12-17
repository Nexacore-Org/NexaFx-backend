// OAuth feature implementation
import {
  Inject,
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  UnprocessableEntityException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import type Redis from 'ioredis';
import { UsersService } from '../users/users.service';
import { OtpsService } from '../otps/otps.service';
import { OtpType } from '../otps/otp.entity';
import { PasswordResetAttempt } from './entities/password-reset-attempt.entity';
import { RefreshTokensService } from '../tokens/refresh-tokens.service';
import { OtpDeliveryService } from './email/otp-delivery.service';
import { StellarService } from '../blockchain/stellar/stellar.service';
import { EncryptionService } from '../common/services/encryption.service';
import { LoginDto } from './dto/login.dto';
import { VerifyLoginOtpDto } from './dto/verify-login-otp.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { SignupDto } from './dto/signup.dto';
import { VerifySignupOtpDto } from './dto/verify-signup-otp.dto';
import { VerifySignupResponseDto } from './dto/signup-response.dto';
import {
  AuthUserResponseDto,
  VerifyLoginOtpResponseDto,
} from './dto/signup-response.dto';
import { VerifyTwoFactorDto } from './dto/verify-2fa.dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { AuditAction } from '../audit-logs/enums/audit-action.enum';
import { ReferralsService } from '../referrals/referrals.service';
import { TwoFactorService } from '../two-factor/two-factor.service';
import { OAuthCodeService } from './oauth-code.service';
import { WalletsService } from '../wallets/wallets.service';
import { OAuthAccount, OAuthProvider } from './entities/oauth-account.entity';
import { I18nService } from 'nestjs-i18n';
import { UnifiedActivityFeedService } from '../unified-activity-feed/unified-activity-feed.service';
import { ActivityFeedType } from '../unified-activity-feed/entities/activity-feed-item.entity';
import { GdprService } from '../modules/gdpr/gdpr.service';
import { REDIS_CLIENT } from '../modules/redis/redis.constants';

const PASSWORD_RESET_RATE_LIMIT_WINDOW_SECONDS = 60 * 60;
const PASSWORD_RESET_RATE_LIMIT_MAX_ATTEMPTS = 3;
const PASSWORD_RESET_RATE_LIMIT_SCRIPT = `
  local attempts = redis.call('INCR', KEYS[1])
  if attempts == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  end
  return attempts
`;

@Injectable()
export class AuthService {
  constructor(
    private readonly usersService: UsersService,
    private readonly otpsService: OtpsService,
    private readonly refreshTokensService: RefreshTokensService,
    private readonly otpDeliveryService: OtpDeliveryService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly stellarService: StellarService,
    private readonly encryptionService: EncryptionService,
    private readonly auditLogsService: AuditLogsService,
    private readonly referralsService: ReferralsService,
    private readonly twoFactorService: TwoFactorService,
    private readonly walletsService: WalletsService,
    private readonly i18nService: I18nService,
    private readonly activityFeedService: UnifiedActivityFeedService,
    private readonly gdprService: GdprService,
    private readonly oauthCodeService: OAuthCodeService,
    @InjectRepository(PasswordResetAttempt)
    private readonly passwordResetAttemptRepository: Repository<PasswordResetAttempt>,
    @InjectRepository(OAuthAccount)
    private readonly oauthAccountRepository: Repository<OAuthAccount>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * Account lockout helpers.
   *
   * Wrong passwords were never counted, so password guessing was limited only
   * by the per-IP throttle; and the OTP counter was a read-modify-write on a
   * stale entity, so parallel guesses all wrote the same value.
   */
  private getMaxLoginAttempts(): number {
    const parsed = parseInt(
      this.configService.get<string>('AUTH_MAX_LOGIN_ATTEMPTS') ?? '5',
      10,
    );
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
  }

  private getLockoutDurationMinutes(): number {
    const parsed = parseInt(
      this.configService.get<string>('AUTH_LOCKOUT_DURATION_MINUTES') ?? '15',
      10,
    );
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 15;
  }

  /**
   * Account state gate for every path that issues a token or sends an OTP.
   *
   * JwtStrategy rejects suspended, deleted and deactivated accounts at request
   * time, but token issuance did not: suspended and soft-deleted users still
   * received OTP emails and fresh token pairs that were then refused, and
   * refreshAccessToken kept minting tokens for deleted accounts.
   */
  private assertAccountUsable(user: {
    isVerified: boolean;
    isActive: boolean;
    isSuspended: boolean;
    isDeleted: boolean;
  }): void {
    if (user.isDeleted) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
    if (user.isSuspended) {
      throw new ForbiddenException('Account is suspended');
    }
    if (!user.isActive) {
      throw new ForbiddenException('Account is deactivated');
    }
  }

  private isLockedOut(user: { lockedUntil: Date | null }): boolean {
    return !!user.lockedUntil && new Date() < user.lockedUntil;
  }

  async login(
    loginDto: LoginDto,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findByEmail(loginDto.email);
    const genericMessage =
      'If an account exists with this email, an OTP has been sent.';

    // Locked accounts get the same generic answer as an unknown one, so the
    // response does not reveal that the address exists.
    if (user && this.isLockedOut(user)) {
      await this.simulateProcessingDelay();

      await this.auditLogsService.logAuthEvent(
        user.id,
        AuditAction.FAILED_LOGIN,
        {
          email: loginDto.email,
          reason: 'Account locked',
          ip: ipAddress,
          device: userAgent,
        },
      );

      return { message: genericMessage };
    }

    if (
      !user ||
      !user.isVerified ||
      !user.isActive ||
      user.isSuspended ||
      user.isDeleted
    ) {
      await this.simulateProcessingDelay();

      // Log failed login attempt
      await this.auditLogsService.logAuthEvent(
        undefined,
        AuditAction.FAILED_LOGIN,
        {
          email: loginDto.email,
          reason: 'User not found or not verified',
          ip: ipAddress,
          device: userAgent,
        },
      );

      return { message: genericMessage };
    }

    if (!user.password) {
      await this.simulateProcessingDelay();

      await this.auditLogsService.logAuthEvent(
        user.id,
        AuditAction.FAILED_LOGIN,
        {
          email: loginDto.email,
          reason: 'OAuth-only account â€” no password set',
          ip: ipAddress,
          device: userAgent,
        },
      );

      return { message: genericMessage };
    }

    const isPasswordValid = await bcrypt.compare(
      loginDto.password,
      user.password,
    );

    if (!isPasswordValid) {
      // simulateProcessingDelay is NOT needed here as bcrypt.compare was already executed
      // and taking the required time.

      await this.usersService.incrementFailedLoginAttempts(
        user.id,
        this.getMaxLoginAttempts(),
        this.getLockoutDurationMinutes(),
      );

      // Log failed login attempt
      await this.auditLogsService.logAuthEvent(
        undefined,
        AuditAction.FAILED_LOGIN,
        {
          email: loginDto.email,
          reason: 'Invalid password',
          ip: ipAddress,
          device: userAgent,
          userId: user.id,
        },
      );

      return { message: genericMessage };
    }

    const otp = await this.otpsService.generateOtp(user, OtpType.LOGIN);
    await this.otpDeliveryService.sendOtp({
      email: user.email,
      type: OtpType.LOGIN,
      otp,
    });

    // Log successful login OTP sent
    await this.auditLogsService.logAuthEvent(user.id, AuditAction.LOGIN, {
      method: 'email',
      status: 'otp_sent',
      ip: ipAddress,
      device: userAgent,
    });

    return { message: genericMessage };
  }

  async loginV2(
    loginDto: LoginDto,
    lang: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findByEmail(loginDto.email);

    // loginV2 checked only isVerified, so a deactivated account could still
    // receive an OTP here while v1 refused it.
    if (
      !user ||
      !user.isVerified ||
      !user.isActive ||
      user.isSuspended ||
      user.isDeleted
    ) {
      await this.simulateProcessingDelay();
      throw new UnauthorizedException(
        this.i18nService.translate('auth.INVALID_CREDENTIALS', { lang }),
      );
    }

    if (this.isLockedOut(user)) {
      await this.simulateProcessingDelay();
      throw new UnauthorizedException(
        this.i18nService.translate('auth.INVALID_CREDENTIALS', { lang }),
      );
    }

    if (!user.password) {
      await this.simulateProcessingDelay();
      throw new UnauthorizedException(
        this.i18nService.translate('auth.INVALID_CREDENTIALS', { lang }),
      );
    }

    const isPasswordValid = await bcrypt.compare(
      loginDto.password,
      user.password,
    );

    if (!isPasswordValid) {
      await this.simulateProcessingDelay();

      await this.usersService.incrementFailedLoginAttempts(
        user.id,
        this.getMaxLoginAttempts(),
        this.getLockoutDurationMinutes(),
      );

      await this.auditLogsService.logAuthEvent(
        user.id,
        AuditAction.FAILED_LOGIN,
        {
          email: loginDto.email,
          reason: 'Invalid password',
          ip: ipAddress,
          device: userAgent,
        },
      );

      throw new UnauthorizedException(
        this.i18nService.translate('auth.INVALID_CREDENTIALS', { lang }),
      );
    }

    const otp = await this.otpsService.generateOtp(user, OtpType.LOGIN);
    await this.otpDeliveryService.sendOtp({
      email: user.email,
      type: OtpType.LOGIN,
      otp,
    });

    return {
      message: this.i18nService.translate('auth.LOGIN_OTP_SENT', { lang }),
    };
  }

  async verifyLoginOtp(
    verifyDto: VerifyLoginOtpDto,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<any> {
    const user = await this.usersService.findByEmail(verifyDto.email);
    if (!user || !user.isVerified) {
      // Log failed OTP verification
      await this.auditLogsService.logAuthEvent(
        undefined,
        AuditAction.FAILED_LOGIN,
        {
          email: verifyDto.email,
          reason: 'Invalid credentials for OTP verification',
          ip: ipAddress,
          device: userAgent,
        },
      );

      throw new UnauthorizedException('Invalid credentials');
    }

    this.assertAccountUsable(user);

    await this.otpsService.validateOtp(user, verifyDto.otp, OtpType.LOGIN);
    await this.usersService.updateByUserId(user.id, {
      failedLoginAttempts: 0,
      lockedUntil: null,
    });

    if (user.isTwoFactorEnabled) {
      const twoFactorToken = this.jwtService.sign(
        {
          sub: user.id,
          email: user.email,
          role: user.role,
          authStage: 'partial_auth',
          typ: 'partial_auth',
          tokenVersion: user.tokenVersion ?? 0,
        },
        {
          expiresIn: '5m',
        },
      );

      await this.auditLogsService.logAuthEvent(user.id, AuditAction.LOGIN, {
        method: 'email',
        status: '2fa_required',
        ip: ipAddress,
        device: userAgent,
      });

      return {
        requiresTwoFactor: true,
        twoFactorToken,
        accessToken: twoFactorToken,
        expiresIn: 300,
        message: 'Two-factor authentication code is required',
      };
    }

    const tokens = await this.issueAuthTokens(user.id, user.email, user.role);

    await this.activityFeedService.append(
      user.id,
      ActivityFeedType.NEW_DEVICE_LOGIN,
    );

    await this.auditLogsService.logAuthEvent(user.id, AuditAction.LOGIN, {
      method: 'email',
      status: 'success',
      ip: ipAddress,
      device: userAgent,
      hasOtp: true,
      hasTwoFactor: false,
    });

    return tokens;
  }

  async verifyTwoFactor(
    verifyDto: VerifyTwoFactorDto,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<any> {
    let decoded: JwtPayload & { authStage?: string };

    try {
      decoded = this.jwtService.verify(verifyDto.twoFactorToken);
    } catch {
      throw new UnauthorizedException('Invalid or expired two-factor token');
    }

    if (
      decoded.authStage !== 'partial_auth' ||
      decoded.typ !== 'partial_auth' ||
      decoded.tokenVersion === undefined
    ) {
      throw new UnauthorizedException('Invalid two-factor token');
    }

    const user = await this.usersService.findById(decoded.sub);

    if (!user || !user.isVerified || !user.isTwoFactorEnabled) {
      throw new UnauthorizedException('Invalid two-factor verification state');
    }
    if (decoded.tokenVersion !== (user.tokenVersion ?? 0)) {
      throw new UnauthorizedException('Session has been revoked');
    }
    this.assertAccountUsable(user);

    const isValid = await this.twoFactorService.verifyTotpCode(
      user.id,
      verifyDto.totpCode,
    );

    if (!isValid) {
      await this.auditLogsService.logAuthEvent(
        user.id,
        AuditAction.FAILED_LOGIN,
        {
          reason: 'Invalid TOTP code',
          ip: ipAddress,
          device: userAgent,
        },
      );
      throw new UnauthorizedException('Invalid two-factor code');
    }

    await this.usersService.updateByUserId(user.id, {
      failedLoginAttempts: 0,
      lockedUntil: null,
    });

    const tokens = await this.issueAuthTokens(user.id, user.email, user.role);

    await this.activityFeedService.append(
      user.id,
      ActivityFeedType.NEW_DEVICE_LOGIN,
    );

    await this.auditLogsService.logAuthEvent(user.id, AuditAction.LOGIN, {
      method: 'email+totp',
      status: 'success',
      ip: ipAddress,
      device: userAgent,
      hasOtp: true,
      hasTwoFactor: true,
    });

    return tokens;
  }

  async forgotPassword(
    forgotDto: ForgotPasswordDto,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findByEmail(forgotDto.email);
    const genericMessage =
      'If an account exists with this email, password reset instructions have been sent.';
    const withinLimit = await this.checkPasswordResetRateLimit(forgotDto.email);

    if (!user || !user.isVerified || !withinLimit) {
      await this.simulateProcessingDelay();
      return { message: genericMessage };
    }

    await this.passwordResetAttemptRepository.save({
      email: forgotDto.email.toLowerCase().trim(),
      ipAddress: ipAddress || null,
    });

    const otp = await this.otpsService.generateOtp(
      user,
      OtpType.PASSWORD_RESET,
    );
    await this.otpDeliveryService.sendOtp({
      email: user.email,
      type: OtpType.PASSWORD_RESET,
      otp,
    });

    // Log password reset request
    await this.auditLogsService.logAuthEvent(
      user.id,
      AuditAction.PASSWORD_RESET_REQUEST,
      {
        email: user.email,
        ip: ipAddress,
        device: userAgent,
      },
    );

    return { message: genericMessage };
  }

  async resetPassword(
    resetDto: ResetPasswordDto,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findByEmail(resetDto.email);
    if (!user || !user.isVerified) {
      throw new UnauthorizedException('Invalid credentials');
    }

    await this.otpsService.validateOtp(
      user,
      resetDto.otp,
      OtpType.PASSWORD_RESET,
    );
    if (
      user.password &&
      (await bcrypt.compare(resetDto.newPassword, user.password))
    ) {
      throw new BadRequestException(
        'New password must be different from current password',
      );
    }
    await this.usersService.updateByUserId(user.id, {
      failedLoginAttempts: 0,
      lockedUntil: null,
    });
    await this.usersService.updatePassword(user.id, resetDto.newPassword);
    await this.usersService.bumpTokenVersion(user.id);
    await this.refreshTokensService.revokeAllUserTokens(user.id);
    await this.otpsService.invalidateAllUserOtps(user.id);

    await this.auditLogsService.logAuthEvent(
      user.id,
      AuditAction.PASSWORD_RESET_COMPLETE,
      {
        email: user.email,
        ip: ipAddress,
        device: userAgent,
      },
    );

    return {
      message:
        'Password has been reset successfully. Please login with your new password.',
    };
  }

  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findById(userId);
    if (!user) throw new UnauthorizedException('User not found');

    if (!user.password) {
      throw new UnauthorizedException('No password set for this account');
    }

    const isPasswordValid = await bcrypt.compare(
      dto.oldPassword,
      user.password,
    );
    if (!isPasswordValid)
      throw new UnauthorizedException('Invalid current password');

    if (await bcrypt.compare(dto.newPassword, user.password)) {
      throw new BadRequestException(
        'New password must be different from current password',
      );
    }

    await this.usersService.updatePassword(user.id, dto.newPassword);
    await this.usersService.bumpTokenVersion(user.id);

    await this.refreshTokensService.revokeAllUserTokens(user.id);
    await this.otpsService.invalidateAllUserOtps(user.id);

    await this.auditLogsService.logAuthEvent(
      user.id,
      AuditAction.PASSWORD_RESET_COMPLETE,
      {
        reason: 'User changed password manually',
        ip: ipAddress,
        device: userAgent,
      },
    );

    return { message: 'Password changed successfully' };
  }

  async refreshAccessToken(refreshToken: string): Promise<{
    accessToken: string;
    expiresIn: number;
    refreshToken: string;
  }> {
    const tokenEntity =
      await this.refreshTokensService.rotateRefreshToken(refreshToken);
    const user = await this.usersService.findById(tokenEntity.userId);

    if (!user || !user.isVerified) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    this.assertAccountUsable(user);

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    };

    const accessToken = this.jwtService.sign(payload);
    const newRefreshToken = await this.refreshTokensService.createRefreshToken(
      user.id,
      tokenEntity.familyId,
    );
    const expiresIn = this.getAccessTokenExpirySeconds();

    return {
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn,
    };
  }

  async signup(
    signupDto: SignupDto,
    ipAddress: string | null = null,
    userAgent: string | null = null,
  ): Promise<{ message: string }> {
    const normalizedEmail = signupDto.email.toLowerCase().trim();
    const normalizedReferralCode = signupDto.referralCode?.toUpperCase().trim();
    const genericMessage =
      'this email is available, a verification code has been sent.';

    // Check if email already exists
    const existingUser = await this.usersService.findByEmail(normalizedEmail);

    const pendingUser =
      existingUser && !existingUser.isVerified ? existingUser : null;

    if (existingUser && existingUser.isVerified) {
      // Email already registered and verified - return generic message to prevent enumeration
      await this.simulateProcessingDelay(signupDto.password);
      return { message: genericMessage };
    }

    // Validation happens before any write: the previous order deleted the
    // pending account first, so a bad phone or referral code left the user
    // with nothing at all.
    if (signupDto.phone) {
      const existingPhone = await this.usersService.findByPhone(
        signupDto.phone,
      );
      if (existingPhone) {
        throw new ConflictException('Phone number is already registered');
      }
    }

    let referredBy: string | null = null;
    if (normalizedReferralCode) {
      const referrer = await this.usersService.findByReferralCode(
        normalizedReferralCode,
      );
      if (!referrer) {
        throw new BadRequestException('Invalid referral code');
      }
      referredBy = referrer.id;
    }

    const generatedReferralCode = await this.generateUniqueReferralCode();
    if (pendingUser) {
      // Re-signup reuses the pending row instead of destroying it, so the
      // user keeps the same id, wallet, GDPR consent and referral, and nobody
      // can wipe another person's in-progress registration.
      await this.usersService.updateByUserId(pendingUser.id, {
        password: signupDto.password
          ? await bcrypt.hash(signupDto.password, 12)
          : pendingUser.password,
        firstName: signupDto.firstName || pendingUser.firstName,
        lastName: signupDto.lastName || pendingUser.lastName,
        phone: signupDto.phone || pendingUser.phone,
      });

      const otp = await this.otpsService.generateOtp(
        pendingUser,
        OtpType.SIGNUP,
      );
      await this.otpDeliveryService.sendOtp({
        email: pendingUser.email,
        type: OtpType.SIGNUP,
        otp,
      });

      return {
        message: 'A verification code has been sent to the pending account',
      };
    }

    // Generate Stellar wallet using blockchain module
    const wallet = await this.stellarService.generateWallet();

    // Encrypt the secret key
    const encryptedSecretKey = this.encryptionService.encrypt(wallet.secretKey);

    // Create user with wallet
    const user = await this.usersService.createUser({
      email: normalizedEmail,
      password: signupDto.password,
      firstName: signupDto.firstName,
      lastName: signupDto.lastName,
      phone: signupDto.phone,
      walletPublicKey: wallet.publicKey,
      walletSecretKeyEncrypted: encryptedSecretKey,
      referralCode: generatedReferralCode,
      referredBy,
      consentGdpr: signupDto.consentGdpr,
      consentGdprAt: new Date(),
      consentGdprVersion:
        this.configService.get<string>('PRIVACY_POLICY_VERSION') || '1.0',
    });

    if (signupDto.consentGdpr) {
      await this.gdprService.recordConsent(
        user.id,
        this.configService.get<string>('PRIVACY_POLICY_VERSION') || '1.0',
        ipAddress,
        userAgent,
      );
    }

    await this.walletsService.seedPrimaryWalletFromUserCredentials(
      user.id,
      wallet.publicKey,
      encryptedSecretKey,
    );

    if (referredBy) {
      await this.referralsService.createPendingReferral(referredBy, user.id);
    }

    // Generate and send OTP
    const fullUser = await this.usersService.findById(user.id);
    if (fullUser) {
      const otp = await this.otpsService.generateOtp(fullUser, OtpType.SIGNUP);
      await this.otpDeliveryService.sendOtp({
        email: fullUser.email,
        type: OtpType.SIGNUP,
        otp,
      });
    }

    return {
      message: 'User has been created and a verification code has been sent',
    };
  }

  async verifySignupOtp(
    verifyDto: VerifySignupOtpDto,
  ): Promise<VerifySignupResponseDto> {
    const user = await this.usersService.findByEmail(verifyDto.email);

    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.isVerified) {
      throw new BadRequestException('Account is already verified');
    }

    // Validate OTP
    await this.otpsService.validateOtp(user, verifyDto.otp, OtpType.SIGNUP);
    await this.usersService.updateByUserId(user.id, {
      failedLoginAttempts: 0,
      lockedUntil: null,
    });

    // Mark user as verified
    await this.usersService.verifyUser(user.id);

    // Generate tokens
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    };

    const accessToken = this.jwtService.sign(payload);
    const refreshToken = await this.refreshTokensService.createRefreshToken(
      user.id,
    );
    const expiresIn = this.getAccessTokenExpirySeconds();

    return {
      accessToken,
      refreshToken,
      expiresIn,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        name: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim(),
        phone: user.phone,
        isVerified: true,
        role: user.role,
        walletPublicKey: user.walletPublicKey,
        createdAt: user.createdAt,
      },
    };
  }

  async resendSignupOtp(email: string): Promise<{ message: string }> {
    const genericMessage =
      'If a pending signup exists, a new verification code has been sent.';

    const user = await this.usersService.findByEmail(email);

    if (!user || user.isVerified) {
      await this.simulateProcessingDelay();
      return { message: genericMessage };
    }

    // Per-address cooldown. The route is unauthenticated and every accepted
    // call sends an email and, when the user has a phone, an SMS, so the
    // per-IP throttle alone still allowed a targeted mail-bomb or SMS-spend
    // run against one address.
    const cooldownSeconds = this.getResendCooldownSeconds();
    const cooldownSet = await this.redis.set(
      `auth:signup:resend:${user.id}`,
      '1',
      'EX',
      cooldownSeconds,
      'NX',
    );
    if (cooldownSet !== 'OK') {
      return { message: genericMessage };
    }

    // Generate and send new OTP
    const otp = await this.otpsService.generateOtp(user, OtpType.SIGNUP);
    await this.otpDeliveryService.sendOtp({
      email: user.email,
      type: OtpType.SIGNUP,
      otp,
    });

    return { message: genericMessage };
  }

  private getResendCooldownSeconds(): number {
    const parsed = parseInt(
      this.configService.get<string>('AUTH_RESEND_COOLDOWN_SECONDS') ?? '60',
      10,
    );
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
  }

  async logout(
    userId: string,
    refreshToken: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<{ message: string }> {
    // Resolving the token first means an unknown, expired or already-revoked
    // token is rejected before anything is written, and the ownership check
    // stops one user from revoking somebody else's session.
    const stored =
      await this.refreshTokensService.validateRefreshToken(refreshToken);

    if (stored.userId !== userId) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    await this.refreshTokensService.revokeRefreshToken(refreshToken);

    await this.auditLogsService.logAuthEvent(userId, AuditAction.LOGOUT, {
      ip: ipAddress,
      device: userAgent,
    });

    return { message: 'Logged out successfully' };
  }

  async logoutAllDevices(
    userId: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<void> {
    await this.usersService.bumpTokenVersion(userId);
    await this.refreshTokensService.revokeAllUserTokens(userId);

    // Log logout from all devices
    await this.auditLogsService.logAuthEvent(userId, AuditAction.LOGOUT, {
      scope: 'all_devices',
      ip: ipAddress,
      device: userAgent,
    });
  }

  private getAccessTokenExpirySeconds(): number {
    const expiresIn = this.configService.get<string>('JWT_EXPIRES_IN') || '15m';
    const match = expiresIn.match(/^(\d+)([smhd])$/);
    if (!match) return 900;

    const value = parseInt(match[1], 10);
    const unit = match[2];

    switch (unit) {
      case 's':
        return value;
      case 'm':
        return value * 60;
      case 'h':
        return value * 3600;
      case 'd':
        return value * 86400;
      default:
        return 900;
    }
  }

  private async generateUniqueReferralCode(): Promise<string> {
    const characters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const codeLength = 8;
    const maxAttempts = 20;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let code = '';
      for (let i = 0; i < codeLength; i++) {
        code += characters[crypto.randomInt(characters.length)];
      }

      const existing = await this.usersService.findByReferralCode(code);
      if (!existing) {
        return code;
      }
    }

    throw new BadRequestException(
      'Unable to generate referral code. Please try again.',
    );
  }

  private async checkPasswordResetRateLimit(email: string): Promise<boolean> {
    const normalizedEmail = email.toLowerCase().trim();
    const emailHash = crypto
      .createHash('sha256')
      .update(normalizedEmail)
      .digest('hex');
    const attempts = Number(
      await this.redis.eval(
        PASSWORD_RESET_RATE_LIMIT_SCRIPT,
        1,
        `auth:password-reset:attempts:${emailHash}`,
        PASSWORD_RESET_RATE_LIMIT_WINDOW_SECONDS,
      ),
    );

    if (!Number.isSafeInteger(attempts) || attempts < 1) {
      throw new Error('Redis returned an invalid password reset attempt count');
    }

    return attempts <= PASSWORD_RESET_RATE_LIMIT_MAX_ATTEMPTS;
  }

  private async simulateProcessingDelay(
    password: string = 'dummy_password',
  ): Promise<void> {
    // Perform a real bcrypt hash to simulate the CPU time taken by bcrypt.compare,
    // which prevents timing attacks that could reveal if a user exists.
    await bcrypt.hash(password, 10);
  }

  async issueFullAccessToken(
    userId: string,
  ): Promise<ReturnType<AuthService['issueAuthTokens']>> {
    const user = await this.usersService.findById(userId);
    if (!user || !user.isVerified) {
      throw new UnauthorizedException('Invalid credentials');
    }
    this.assertAccountUsable(user);
    return this.issueAuthTokens(user.id, user.email, user.role);
  }

  /**
   * The post-authentication step shared by password, OTP and OAuth logins.
   *
   * OAuth used to call issueFullAccessToken directly, which only checked
   * isVerified: a 2FA-enabled user got a full session, and suspended,
   * deactivated or deleted users could still sign in through a provider.
   */
  async completeOAuthLogin(userId: string): Promise<{
    requiresTwoFactor: boolean;
  }> {
    const user = await this.usersService.findById(userId);

    if (!user || !user.isVerified) {
      throw new UnauthorizedException('Invalid credentials');
    }

    this.assertAccountUsable(user);

    if (user.isTwoFactorEnabled) {
      await this.auditLogsService.logAuthEvent(user.id, AuditAction.LOGIN, {
        method: 'oauth',
        status: '2fa_required',
      });

      return { requiresTwoFactor: true };
    }

    return { requiresTwoFactor: false };
  }

  /**
   * Trades the one-time code from an OAuth redirect for tokens.
   *
   * The code is consumed on first use, so a leaked redirect URL cannot be
   * replayed, and a 2FA-enabled user only receives the short-lived
   * partial_auth token.
   */
  async exchangeOauthCode(
    code: string,
  ): Promise<
    Partial<VerifyLoginOtpResponseDto> & { requiresTwoFactor?: boolean }
  > {
    const payload = await this.oauthCodeService.consume(code);

    if (!payload) {
      throw new UnauthorizedException('Invalid or expired OAuth code');
    }

    const user = await this.usersService.findById(payload.userId);
    if (!user || !user.isVerified) {
      throw new UnauthorizedException('Invalid or expired OAuth code');
    }

    this.assertAccountUsable(user);

    if (payload.requiresTwoFactor || user.isTwoFactorEnabled) {
      return {
        requiresTwoFactor: true,
        accessToken: this.jwtService.sign(
          {
            sub: user.id,
            email: user.email,
            role: user.role,
            authStage: 'partial_auth',
            typ: 'partial_auth',
            tokenVersion: user.tokenVersion ?? 0,
          },
          { expiresIn: '5m' },
        ),
        expiresIn: 300,
      };
    }

    return this.issueAuthTokens(user.id, user.email, user.role);
  }

  async getUserIdFromPartialAuth(token: string): Promise<string> {
    let decoded: JwtPayload & { authStage?: string };

    try {
      decoded = this.jwtService.verify(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired two-factor token');
    }

    if (
      decoded.authStage !== 'partial_auth' ||
      decoded.typ !== 'partial_auth' ||
      decoded.tokenVersion === undefined
    ) {
      throw new UnauthorizedException('Invalid two-factor token');
    }

    const user = await this.usersService.findById(decoded.sub);
    if (!user || !user.isVerified || !user.isTwoFactorEnabled) {
      throw new UnauthorizedException('Invalid two-factor verification state');
    }
    if (decoded.tokenVersion !== (user.tokenVersion ?? 0)) {
      throw new UnauthorizedException('Session has been revoked');
    }
    this.assertAccountUsable(user);

    return user.id;
  }

  async handleOAuthLogin(params: {
    provider: OAuthProvider;
    providerAccountId: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    accessToken: string;
    refreshToken: string | null;
    profile: Record<string, any>;
  }): Promise<{ user: any; isNew: boolean }> {
    const { provider, providerAccountId, email } = params;
    const normalizedEmail = email.toLowerCase().trim();

    const encryptedAccessToken = this.encryptionService.encrypt(
      params.accessToken,
    );
    const encryptedRefreshToken = params.refreshToken
      ? this.encryptionService.encrypt(params.refreshToken)
      : null;

    const existingAccount = await this.oauthAccountRepository.findOne({
      where: { provider, providerAccountId },
      relations: ['user'],
    });

    if (existingAccount) {
      existingAccount.accessToken = encryptedAccessToken;
      existingAccount.refreshToken = encryptedRefreshToken;
      existingAccount.profile = params.profile;
      await this.oauthAccountRepository.save(existingAccount);

      return { user: existingAccount.user, isNew: false };
    }

    const user = await this.usersService.findByEmail(normalizedEmail);

    if (user) {
      // Linking by email alone hands the account to whoever can present that
      // address on the provider. Only an already-verified local address may be
      // attached automatically; anything else has to go through an explicit,
      // authenticated link.
      if (!user.isEmailVerified) {
        throw new ConflictException(
          'An account with this email already exists but its address is not verified. Sign in with your password and link the provider from your profile.',
        );
      }

      await this.oauthAccountRepository.save(
        this.oauthAccountRepository.create({
          userId: user.id,
          provider,
          providerAccountId,
          accessToken: encryptedAccessToken,
          refreshToken: encryptedRefreshToken,
          profile: params.profile,
        }),
      );

      return { user, isNew: false };
    }

    const wallet = await this.stellarService.generateWallet();
    const encryptedSecretKey = this.encryptionService.encrypt(wallet.secretKey);
    const referralCode = await this.generateUniqueReferralCode();

    const createdUser = await this.usersService.createUser({
      email: normalizedEmail,
      firstName: params.firstName ?? undefined,
      lastName: params.lastName ?? undefined,
      walletPublicKey: wallet.publicKey,
      walletSecretKeyEncrypted: encryptedSecretKey,
      referralCode,
    });

    await this.usersService.verifyUser(createdUser.id);
    await this.walletsService.seedPrimaryWalletFromUserCredentials(
      createdUser.id,
      wallet.publicKey,
      encryptedSecretKey,
    );

    await this.oauthAccountRepository.save(
      this.oauthAccountRepository.create({
        userId: createdUser.id,
        provider,
        providerAccountId,
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        profile: params.profile,
      }),
    );

    const fullUser = await this.usersService.findById(createdUser.id);
    return { user: fullUser, isNew: true };
  }

  async unlinkOAuth(userId: string, provider: OAuthProvider): Promise<void> {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    if (!user.password) {
      throw new UnprocessableEntityException(
        'Cannot unlink the only authentication method. Set a password first.',
      );
    }

    const account = await this.oauthAccountRepository.findOne({
      where: { userId, provider },
    });

    if (!account) {
      throw new BadRequestException(`No linked ${provider} account found`);
    }

    await this.oauthAccountRepository.delete(account.id);
  }

  async setPassword(
    userId: string,
    newPassword: string,
    otp: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<void> {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    if (user.password) {
      throw new BadRequestException('User already has a password set');
    }

    await this.otpsService.validateOtp(user, otp, OtpType.PASSWORD_RESET);

    await this.usersService.updatePassword(userId, newPassword);
    await this.usersService.bumpTokenVersion(user.id);
    await this.refreshTokensService.revokeAllUserTokens(user.id);
    await this.otpsService.invalidateAllUserOtps(user.id);

    await this.auditLogsService.logAuthEvent(
      user.id,
      AuditAction.PASSWORD_RESET_COMPLETE,
      {
        reason: 'User set password for OAuth-only account',
        ip: ipAddress,
        device: userAgent,
      },
    );
  }

  private async issueAuthTokens(
    userId: string,
    email: string,
    role: string,
  ): Promise<VerifyLoginOtpResponseDto> {
    const user = await this.usersService.findById(userId);
    const payload: JwtPayload = {
      sub: userId,
      email,
      role,
      typ: 'access',
      tokenVersion: user?.tokenVersion ?? 0,
    };
    const authUser: AuthUserResponseDto = {
      id: userId,
      email,
      firstName: user?.firstName ?? null,
      lastName: user?.lastName ?? null,
      name: `${user?.firstName ?? ''} ${user?.lastName ?? ''}`.trim(),
      role: role as any,
      walletPublicKey: user?.walletPublicKey ?? null,
    };
    return {
      accessToken: this.jwtService.sign(payload),
      refreshToken: await this.refreshTokensService.createRefreshToken(userId),
      expiresIn: this.getAccessTokenExpirySeconds(),
      user: authUser,
    };
  }
}
