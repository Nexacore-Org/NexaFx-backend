import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddVaultAutoDepositAndEscrowCancelFields20261218000000
  implements MigrationInterface
{
  name = 'AddVaultAutoDepositAndEscrowCancelFields20261218000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Issue 1731: idempotency guard for auto-deposits
    await queryRunner.query(`
      ALTER TABLE "savings_vaults"
        ADD COLUMN IF NOT EXISTS "lastAutoDepositAt" TIMESTAMP WITH TIME ZONE
    `);

    // Issue 1733: cancel support for PENDING escrows + refund reason
    await queryRunner.query(`
      ALTER TABLE "escrows"
        ADD COLUMN IF NOT EXISTS "cancelledAt" TIMESTAMP WITH TIME ZONE
    `);
    await queryRunner.query(`
      ALTER TABLE "escrows"
        ADD COLUMN IF NOT EXISTS "refundReason" TEXT
    `);
    // Add CANCELLED to the escrows status enum
    await queryRunner.query(`
      ALTER TYPE "public"."escrows_status_enum" ADD VALUE IF NOT EXISTS 'CANCELLED'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "escrows" DROP COLUMN IF EXISTS "refundReason"
    `);
    await queryRunner.query(`
      ALTER TABLE "escrows" DROP COLUMN IF EXISTS "cancelledAt"
    `);
    await queryRunner.query(`
      ALTER TABLE "savings_vaults" DROP COLUMN IF EXISTS "lastAutoDepositAt"
    `);
  }
}
