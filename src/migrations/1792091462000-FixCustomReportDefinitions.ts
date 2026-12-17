import { MigrationInterface, QueryRunner } from 'typeorm';

export class FixCustomReportDefinitions1792091462000
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    const table = 'custom_report_definitions';
    if (!(await queryRunner.hasTable(table))) {
      return;
    }

    // Rename the drifted userId column to the entity's createdBy column.
    if (
      (await queryRunner.hasColumn(table, 'userId')) &&
      !(await queryRunner.hasColumn(table, 'createdBy'))
    ) {
      await queryRunner.renameColumn(table, 'userId', 'createdBy');
    }

    // Convert the entity column from varchar to the ReportEntityTarget enum.
    await queryRunner.query(
      `DO $$ BEGIN
         CREATE TYPE "custom_report_definitions_entity_enum" AS ENUM ('TRANSACTIONS', 'USERS', 'KYC');
       EXCEPTION WHEN duplicate_object THEN NULL;
       END $$;`,
    );

    const [entityColumn] = await queryRunner.query(
      `SELECT data_type, udt_name
         FROM information_schema.columns
        WHERE table_name = $1 AND column_name = 'entity'`,
      [table],
    );
    if (
      entityColumn &&
      (entityColumn.data_type !== 'USER-DEFINED' ||
        entityColumn.udt_name !== 'custom_report_definitions_entity_enum')
    ) {
      await queryRunner.query(
        `ALTER TABLE "custom_report_definitions"
           ALTER COLUMN "entity" TYPE "custom_report_definitions_entity_enum"
           USING ("entity"::text::"custom_report_definitions_entity_enum")`,
      );
    }

    // Align filters with the entity: jsonb, default {}, not null.
    await queryRunner.query(
      `UPDATE "custom_report_definitions"
          SET "filters" = '{}'::jsonb
        WHERE "filters" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "custom_report_definitions"
         ALTER COLUMN "filters" SET DEFAULT '{}'::jsonb,
         ALTER COLUMN "filters" SET NOT NULL`,
    );

    // The original migration used `array: true`, which was ignored, leaving a
    // plain text column. Convert it to text[] to match the entity.
    const [columnsColumn] = await queryRunner.query(
      `SELECT data_type
         FROM information_schema.columns
        WHERE table_name = $1 AND column_name = 'columns'`,
      [table],
    );
    if (columnsColumn && columnsColumn.data_type === 'text') {
      await queryRunner.query(
        `UPDATE "custom_report_definitions"
            SET "columns" = '{}'
          WHERE "columns" IS NULL`,
      );
      await queryRunner.query(
        `ALTER TABLE "custom_report_definitions"
           ALTER COLUMN "columns" TYPE text[]
           USING string_to_array("columns", ',')`,
      );
    }
    await queryRunner.query(
      `UPDATE "custom_report_definitions"
          SET "columns" = '{}'
        WHERE "columns" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "custom_report_definitions"
         ALTER COLUMN "columns" SET NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const table = 'custom_report_definitions';
    if (!(await queryRunner.hasTable(table))) {
      return;
    }

    const [columnsColumn] = await queryRunner.query(
      `SELECT data_type
         FROM information_schema.columns
        WHERE table_name = $1 AND column_name = 'columns'`,
      [table],
    );
    if (columnsColumn && columnsColumn.data_type === 'ARRAY') {
      await queryRunner.query(
        `ALTER TABLE "custom_report_definitions"
           ALTER COLUMN "columns" TYPE text
           USING array_to_string("columns", ',')`,
      );
    }
    await queryRunner.query(
      `ALTER TABLE "custom_report_definitions"
         ALTER COLUMN "columns" DROP NOT NULL`,
    );

    await queryRunner.query(
      `ALTER TABLE "custom_report_definitions"
         ALTER COLUMN "filters" DROP NOT NULL,
         ALTER COLUMN "filters" DROP DEFAULT`,
    );

    const [entityColumn] = await queryRunner.query(
      `SELECT data_type
         FROM information_schema.columns
        WHERE table_name = $1 AND column_name = 'entity'`,
      [table],
    );
    if (entityColumn && entityColumn.data_type === 'USER-DEFINED') {
      await queryRunner.query(
        `ALTER TABLE "custom_report_definitions"
           ALTER COLUMN "entity" TYPE varchar
           USING "entity"::text`,
      );
      await queryRunner.query(
        `DROP TYPE IF EXISTS "custom_report_definitions_entity_enum"`,
      );
    }

    if (
      (await queryRunner.hasColumn(table, 'createdBy')) &&
      !(await queryRunner.hasColumn(table, 'userId'))
    ) {
      await queryRunner.renameColumn(table, 'createdBy', 'userId');
    }
  }
}
