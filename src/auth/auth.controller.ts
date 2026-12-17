// OAuth feature implementation
import {
  Controller,
  Post,
  Get,
  Body,
  HttpCode,
  HttpStatus,
  Req,
  Res,
  UseGuards,
  UseFilters,
  Version,
} from '@nestjs/common';
import { I18n, I18nContext } from 'nestjs-i18n';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthService } from './auth.service';
import { OAuthCodeService } from './oauth-code.service';
import { ExchangeOauthCodeDto } from './dto/exchange-oauth-code.dto';
import { Public } from './decorators/public.decorator';
import { BlockDuringImpersonation } from '../common/guards/impersonation-restriction.guard';
import { OAuthFailureFilter } from './filters/oauth-failure.filter';
import {
  CurrentUser,
  CurrentUserPayload,
} from './decorators/current-user.decorator';
import { LoginDto } from './dto/login.dto';
import { LogoutDto } from './dto/logout.dto';
import { VerifyLoginOtpDto } from './dto/verify-login-otp.dto';
import { VerifyTwoFactorDto } from './dto/verify-2fa.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SignupDto } from './dto/signup.dto';
import { VerifySignupOtpDto } from './dto/verify-signup-otp.dto';
import { VerifySignupResponseDto } from './dto/signup-response.dto';
import { VerifyLoginOtpResponseDto } from './dto/signup-response.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { UnlinkOauthDto } from './dto/unlink-oauth.dto';
import { SetPasswordDto } from './dto/set-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { Throttle } from '@nestjs/throttler';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
    private readonly oauthCodeService: OAuthCodeService,
  ) {}

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Initiate login with email and password' })
  @ApiBody({ type: LoginDto })
  @ApiResponse({
    status: 200,
    description: 'OTP sent successfully',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid request body' })
  async login(@Body() loginDto: LoginDto, @Req() req: any) {
    const ipAddress = req.ip || req.connection?.remoteAddress || null;
    const userAgent = req.get('User-Agent') || null;
    return this.authService.login(loginDto, ipAddress, userAgent);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Version('2')
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Initiate login with email and password (v2)' })
  @ApiBody({ type: LoginDto })
  async loginV2(
    @Body() loginDto: LoginDto,
    @I18n() i18n: I18nContext,
    @Req() req: any,
  ) {
    const ipAddress = req.ip || req.connection?.remoteAddress || null;
    const userAgent = req.get('User-Agent') || null;
    return this.authService.loginV2(loginDto, i18n.lang, ipAddress, userAgent);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('verify-login-otp')
  @Post('verify-login-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify login OTP and receive access tokens' })
  @ApiBody({ type: VerifyLoginOtpDto })
  @ApiResponse({
    status: 200,
    description:
      'OTP verified. Returns full auth tokens + user object (including name) when no 2FA is required, or a twoFactorToken challenge when 2FA is enabled.',
    type: VerifyLoginOtpResponseDto,
  })
  @ApiResponse({ status: 401, description: 'Invalid or expired OTP' })
  @ApiResponse({ status: 400, description: 'Invalid request body' })
  async verifyLoginOtp(@Body() verifyDto: VerifyLoginOtpDto, @Req() req: any) {
    const ipAddress = req.ip || req.connection?.remoteAddress || null;
    const userAgent = req.get('User-Agent') || null;
    return this.authService.verifyLoginOtp(verifyDto, ipAddress, userAgent);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_TWO_FACTOR_LIMIT ?? 5),
    },
  })
  @Post('verify-2fa')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify authenticator app TOTP and receive access tokens',
  })
  @ApiBody({ type: VerifyTwoFactorDto })
  @ApiResponse({
    status: 200,
    description:
      '2FA verified. Returns full auth tokens + user object (including name).',
    type: VerifyLoginOtpResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Invalid or expired 2FA token/code',
  })
  async verifyTwoFactor(
    @Body() verifyDto: VerifyTwoFactorDto,
    @Req() req: any,
  ) {
    const ipAddress = req.ip || req.connection?.remoteAddress || null;
    const userAgent = req.get('User-Agent') || null;
    return this.authService.verifyTwoFactor(verifyDto, ipAddress, userAgent);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Initiate password reset flow' })
  @ApiBody({ type: ForgotPasswordDto })
  @ApiResponse({
    status: 200,
    description: 'Password reset OTP sent',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid request body' })
  async forgotPassword(@Body() forgotDto: ForgotPasswordDto, @Req() req: any) {
    const ipAddress = req.ip || req.connection?.remoteAddress || null;
    const userAgent = req.get('User-Agent') || null;
    const ipAddress = req.ip || req.connection?.remoteAddress;
    const userAgent = req.get('User-Agent');
    return this.authService.forgotPassword(forgotDto, ipAddress, userAgent);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reset password using OTP',
    description:
      'Completes the password-reset flow. Call POST /auth/forgot-password first ' +
      'to receive a 6-digit OTP by email, then submit that OTP here together with ' +
      'the registered email and the desired new password.',
  })
  @ApiBody({ type: ResetPasswordDto })
  @ApiResponse({
    status: 200,
    description: 'Password reset successfully',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed â€” one or more fields are missing or invalid. ' +
      'The response body contains an `errors` array with per-field messages.',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean', example: false },
        statusCode: { type: 'number', example: 400 },
        message: { type: 'string', example: 'Validation failed' },
        errors: {
          type: 'array',
          items: { type: 'string' },
          example: [
            'email must be a valid email address',
            'otp must be exactly 6 characters',
            'newPassword must be at least 12 characters',
          ],
        },
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Invalid or expired OTP, or account not found',
  })
  async resetPassword(@Body() resetDto: ResetPasswordDto, @Req() req: any) {
    const ipAddress = req.ip || req.connection?.remoteAddress || null;
    const userAgent = req.get('User-Agent') || null;
    return this.authService.resetPassword(resetDto, ipAddress, userAgent);
  }

  @Post('change-password')
  @BlockDuringImpersonation()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Change password for authenticated user' })
  @ApiBody({ type: ChangePasswordDto })
  @ApiResponse({ status: 200, description: 'Password changed successfully' })
  async changePassword(@Req() req: any, @Body() dto: ChangePasswordDto) {
    const userId = req.user.userId;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.get('User-Agent');
    return this.authService.changePassword(userId, dto, ipAddress, userAgent);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('refresh')
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rotate the refresh token and issue a new token pair',
  })
  @ApiBody({ type: RefreshTokenDto })
  @ApiResponse({
    status: 200,
    description: 'Presented refresh token revoked and a new pair issued',
    schema: {
      type: 'object',
      properties: {
        accessToken: { type: 'string' },
        refreshToken: { type: 'string' },
        expiresIn: { type: 'number' },
      },
    },
  })
  @ApiResponse({ status: 401, description: 'Invalid or expired refresh token' })
  async refreshToken(@Body() dto: RefreshTokenDto) {
    return this.authService.refreshAccessToken(dto.refreshToken);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('signup')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Register a new user account' })
  @ApiBody({ type: SignupDto })
  @ApiResponse({
    status: 200,
    description: 'Account created, OTP sent to email',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 409, description: 'Phone already registered' })
  @ApiResponse({ status: 400, description: 'Invalid request body' })
  async signup(@Body() signupDto: SignupDto, @Req() req: any) {
    const ipAddress = req.ip || req.connection?.remoteAddress || null;
    const userAgent = req.get('User-Agent') || null;
    return this.authService.signup(signupDto, ipAddress, userAgent);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('verify-signup-otp')
  @Post('verify-signup-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify signup OTP and complete registration' })
  @ApiBody({ type: VerifySignupOtpDto })
  @ApiResponse({
    status: 200,
    description: 'Signup verified, tokens issued',
    type: VerifySignupResponseDto,
  })
  @ApiResponse({ status: 401, description: 'Invalid or expired OTP' })
  @ApiResponse({
    status: 400,
    description: 'Account already verified or invalid request',
  })
  async verifySignupOtp(@Body() verifyDto: VerifySignupOtpDto) {
    return this.authService.verifySignupOtp(verifyDto);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('resend-signup-otp')
  @Post('resend-signup-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend signup verification OTP' })
  @ApiBody({ type: ForgotPasswordDto })
  @ApiResponse({
    status: 200,
    description: 'If a pending signup exists, OTP has been resent',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid request body' })
  async resendSignupOtp(@Body() dto: ForgotPasswordDto) {
    return this.authService.resendSignupOtp(dto.email);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Logout current session' })
  @ApiResponse({
    status: 200,
    description: 'Logout successful',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 401,
    description: 'Refresh token unknown or not owned by the caller',
  })
  async logout(@Req() req: any, @Body() dto: LogoutDto) {
    const userId = req.user.userId;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.get('User-Agent');

    return this.authService.logout(
      userId,
      dto.refreshToken,
      ipAddress,
      userAgent,
    );
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Logout from all devices' })
  @ApiResponse({
    status: 200,
    description: 'Logout from all devices successful',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async logoutAllDevices(@Req() req: any) {
    const userId = req.user.userId;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.get('User-Agent');

    await this.authService.logoutAllDevices(userId, ipAddress, userAgent);
    return { message: 'Logged out from all devices successfully' };
  }

  /** Completes an OAuth callback and redirects with a one-time code, never a token. */
  private async completeOauthRedirect(
    result: any,
    res: Response,
  ): Promise<void> {
    const failureUrl = this.configService.get<string>(
      'OAUTH_FAILURE_REDIRECT',
      'http://localhost:3001/login?error=oauth_failed',
    );

    if (result?.error) {
      res.redirect(failureUrl);
      return;
    }

    try {
      const login = await this.authService.completeOAuthLogin(result.user.id);
      const code = await this.oauthCodeService.issue({
        userId: result.user.id,
        requiresTwoFactor: login.requiresTwoFactor,
        isNew: Boolean(result.isNew),
      });

      const redirectUrl = new URL(
        this.configService.get<string>(
          'OAUTH_SUCCESS_REDIRECT',
          'http://localhost:3001/auth/callback',
        ),
      );
      redirectUrl.searchParams.set('code', code);
      redirectUrl.searchParams.set('isNew', String(Boolean(result.isNew)));
      if (login.requiresTwoFactor) {
        redirectUrl.searchParams.set('requiresTwoFactor', 'true');
      }

      res.redirect(redirectUrl.toString());
    } catch (error) {
      res.redirect(failureUrl);
    }
  }
  @Public()
  @Get('google')
  @UseGuards(AuthGuard('google'))
  @ApiOperation({ summary: 'Redirect to Google OAuth consent screen' })
  async googleAuth() {}

  @Public()
  @Get('google/callback')
  @UseGuards(AuthGuard('google'))
  @UseFilters(OAuthFailureFilter)
  @ApiOperation({ summary: 'Google OAuth callback handler' })
  async googleAuthCallback(
    @Req() req: any,
    @Res() res: Response,
  ): Promise<void> {
    await this.completeOauthRedirect(req.user, res);
  }

  @Public()
  @Get('github')
  @UseGuards(AuthGuard('github'))
  @ApiOperation({ summary: 'Redirect to GitHub OAuth consent screen' })
  async githubAuth() {}

  @Public()
  @Get('github/callback')
  @UseGuards(AuthGuard('github'))
  @UseFilters(OAuthFailureFilter)
  @ApiOperation({ summary: 'GitHub OAuth callback handler' })
  async githubAuthCallback(
    @Req() req: any,
    @Res() res: Response,
  ): Promise<void> {
    await this.completeOauthRedirect(req.user, res);
  }

  @Public()
  @Throttle({
    default: {
      ttl: 60 * 1000,
      limit: Number(process.env.THROTTLE_AUTH_LIMIT ?? 5),
    },
  })
  @Post('oauth/exchange')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Exchange a one-time OAuth authorisation code for tokens',
  })
  @ApiResponse({ status: 200, description: 'Tokens issued' })
  @ApiResponse({
    status: 401,
    description: 'Code unknown, expired or already used',
  })
  async exchangeOauthCode(@Body() dto: ExchangeOauthCodeDto) {
    return this.authService.exchangeOauthCode(dto.code);
  }

  @Post('oauth/unlink')
  @BlockDuringImpersonation()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Unlink an OAuth provider from your account' })
  @ApiBody({ type: UnlinkOauthDto })
  @ApiResponse({ status: 200, description: 'OAuth account unlinked' })
  @ApiResponse({
    status: 422,
    description: 'Cannot unlink â€” no password set',
  })
  async unlinkOauth(@Req() req: any, @Body() dto: UnlinkOauthDto) {
    const userId = req.user.userId;
    await this.authService.unlinkOAuth(userId, dto.provider);
    return { message: `${dto.provider} account unlinked successfully` };
  }

  @Post('set-password')
  @BlockDuringImpersonation()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set a password for OAuth-only accounts' })
  @ApiBody({ type: SetPasswordDto })
  @ApiResponse({ status: 200, description: 'Password set successfully' })
  @ApiResponse({ status: 400, description: 'User already has a password' })
  async setPassword(@Req() req: any, @Body() dto: SetPasswordDto) {
    const userId = req.user.userId;
    const ipAddress = req.ip || req.connection?.remoteAddress;
    const userAgent = req.get('User-Agent');
    await this.authService.setPassword(
      userId,
      dto.newPassword,
      dto.otp,
      ipAddress,
      userAgent,
    );
    return {
      message:
        'Password set successfully. You can now log in with your email and password.',
    };
  }
}
