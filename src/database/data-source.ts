import { DataSource } from 'typeorm';
import { config } from 'dotenv';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';

config();

const isProd = process.env.NODE_ENV === 'production';
const isDev = process.env.NODE_ENV === 'development';

/**
 * Resolve the entity/migration globs for the directory the TypeORM CLI is
 * running from.
 *
 * The CLI is launched either through `typeorm-ts-node-commonjs` from `src/`
 * (development) or as a plain Node process against the compiled `dist/` tree
 * (production image, which ships neither `src/` nor `ts-node`). TypeORM matches
 * these globs by extension, so the extension has to follow the running file —
 * hardcoding a TypeScript-only, `src/`-based glob made production migrations
 * impossible.
 */
export function buildGlobPaths(
  databaseDir: string,
  extension: '.ts' | '.js',
): { entities: string[]; migrations: string[] } {
  // Normalise separators: glob matchers expect forward slashes.
  const root = join(databaseDir, '..').split('\\').join('/');
  const migrationsDir = `${root}/migrations`;

  // List migration files explicitly so numbered *.spec.ts files can never be
  // picked up by the TypeORM CLI in source or compiled builds.
  let migrations: string[] = [];
  if (existsSync(migrationsDir)) {
    const suffix = extension.replace('.', '\\.');
    const filePattern = new RegExp(`^[0-9].*${suffix}$`);
    migrations = readdirSync(migrationsDir)
      .filter((file) => filePattern.test(file) && !file.includes('.spec.'))
      .sort()
      .map((file) => `${migrationsDir}/${file}`);
  }

  return {
    entities: [`${root}/**/*.entity${extension}`],
    migrations,
  };
}

const extension: '.ts' | '.js' = __filename.endsWith('.js') ? '.js' : '.ts';
const { entities, migrations } = buildGlobPaths(__dirname, extension);

// TypeORM CLI datasource for migrations and CLI commands
// synchronize: false and correct migrations config are set for safety
export const AppDataSource = new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  synchronize: false, // Never auto-sync in CLI
  logging: isDev,
  // Wrap each migration in its own transaction (instead of all of them in a
  // single one) so migrations that opt out via `transaction = false` — e.g.
  // AddMissingIndexes, which needs CREATE INDEX CONCURRENTLY — actually run
  // outside a transaction block.
  migrationsTransactionMode: 'each',
  entities,
  migrations,
  extra: {
    max: 10,
    idleTimeoutMillis: 30000,
  },
  ssl: isProd ? { rejectUnauthorized: false } : false,
});
