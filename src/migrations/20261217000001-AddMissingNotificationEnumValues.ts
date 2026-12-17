import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * #1724: Add all NotificationType enum values that are referenced in the
 * application code (push-notifications.service, notifications.service, etc.)
 * but were never added to the notifications_type_enum Postgres type.
 *
 * Values already present (via CreateNotifications or AddNotificationDeepLinks):
 *   TRANSACTION, KYC, RATE_ALERT, SYSTEM,
 *   KYC_APPROVED, KYC_REJECTED, RATE_ALERT_TRIGGERED,
 *   ESCROW_FUNDED, ESCROW_RELEASED, ESCROW_DISPUTED,
 *   VAULT_MATURITY, SUPPORT_TICKET_UPDATE, SECURITY_ALERT,
 *   LOAN_REPAYMENT_DUE, STAKING_UNLOCK
 *
 * Values added here:
 *   OTP, MESSAGING, CONTRIBUTION, INVITATION, SWAP_COMPLETED,
 *   WALLET_UPDATED, TRANSACTION_FAILED, DEPOSIT_CONFIRMED,
 *   WITHDRAWAL_PROCESSED, REFERRAL_REWARDED, SPENDING_GOAL_WARNING
 */
export class AddMissingNotificationEnumValues20261217000001
  implements MigrationInterface
{
  name = 'AddMissingNotificationEnumValues20261217000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'OTP'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'MESSAGING'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'CONTRIBUTION'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'INVITATION'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'SWAP_COMPLETED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'WALLET_UPDATED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'TRANSACTION_FAILED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'DEPOSIT_CONFIRMED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'WITHDRAWAL_PROCESSED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'REFERRAL_REWARDED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."notifications_type_enum" ADD VALUE IF NOT EXISTS 'SPENDING_GOAL_WARNING'`,
    );
  }

  public async down(): Promise<void> {
    // PostgreSQL does not support removing enum values without recreating the
    // type. Rolling back is intentionally a no-op; remove stale rows manually
    // if a rollback is needed.
  }
}
