import { MigrationInterface, QueryRunner } from 'typeorm';

export class FixDaoAnalyticsPortfolioPersistence20261217000000 implements MigrationInterface {
  name = 'FixDaoAnalyticsPortfolioPersistence20261217000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "proposals"
      ADD COLUMN IF NOT EXISTS "electorateCount" integer NOT NULL DEFAULT 0
    `);
    await queryRunner.query(`
      UPDATE "proposals" proposal
      SET "electorateCount" = (
        SELECT COUNT(*)
        FROM "proposal_balance_snapshots" snapshot
        WHERE snapshot."proposalId" = proposal."id"
      )
    `);

    await queryRunner.query(`
      ALTER TABLE "report_export_jobs"
      ADD COLUMN IF NOT EXISTS "fileUrl" varchar(500)
    `);
    await queryRunner.query(`
      ALTER TYPE "public"."report_export_jobs_format_enum"
      ADD VALUE IF NOT EXISTS 'XLSX'
    `);

    await queryRunner.query(`
      UPDATE "transactions" t
      SET "categoryId" = category."id"
      FROM "transaction_categories" category
      WHERE t."categoryId" IS NULL
        AND t."metadata"->>'categoryId' = category."id"::text
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "portfolio_snapshots" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "userId" uuid NOT NULL,
        "snapshotDate" date NOT NULL,
        "totalValueUsd" decimal(24,8) NOT NULL,
        "holdings" jsonb NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_portfolio_snapshots_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`
      ALTER TABLE "portfolio_snapshots"
      ADD COLUMN IF NOT EXISTS "snapshotDate" date
    `);
    await queryRunner.query(`
      UPDATE "portfolio_snapshots"
      SET "snapshotDate" = ("createdAt" AT TIME ZONE 'UTC')::date
      WHERE "snapshotDate" IS NULL
    `);
    await queryRunner.query(`
      DELETE FROM "portfolio_snapshots" older
      USING "portfolio_snapshots" newer
      WHERE older."userId" = newer."userId"
        AND older."snapshotDate" = newer."snapshotDate"
        AND (older."createdAt", older."id") < (newer."createdAt", newer."id")
    `);
    await queryRunner.query(`
      ALTER TABLE "portfolio_snapshots"
      ALTER COLUMN "snapshotDate" SET NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_portfolio_snapshots_userId"
      ON "portfolio_snapshots" ("userId")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_portfolio_snapshots_userId_createdAt"
      ON "portfolio_snapshots" ("userId", "createdAt")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_portfolio_snapshots_userId_snapshotDate"
      ON "portfolio_snapshots" ("userId", "snapshotDate")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS "portfolio_snapshots"');
    await queryRunner.query(
      'ALTER TABLE "proposals" DROP COLUMN IF EXISTS "electorateCount"',
    );
    await queryRunner.query(
      'ALTER TABLE "report_export_jobs" DROP COLUMN IF EXISTS "fileUrl"',
    );
    await queryRunner.query(`
      ALTER TABLE "report_export_jobs"
      ALTER COLUMN "format" TYPE text USING "format"::text
    `);
    await queryRunner.query(
      'DROP TYPE "public"."report_export_jobs_format_enum"',
    );
    await queryRunner.query(`
      CREATE TYPE "public"."report_export_jobs_format_enum" AS ENUM ('CSV', 'PDF')
    `);
    await queryRunner.query(`
      ALTER TABLE "report_export_jobs"
      ALTER COLUMN "format" TYPE "public"."report_export_jobs_format_enum"
      USING "format"::"public"."report_export_jobs_format_enum"
    `);
  }
}
