import { AppDataSource, buildGlobPaths } from './data-source';

/**
 * #1325: the CLI data source hardcoded TypeScript-only globs rooted at `src/`,
 * so migrations could not run from the compiled production image (which ships
 * `dist/` and production dependencies only — no `src/`, no ts-node).
 */
describe('data-source glob resolution (#1325)', () => {
  it('uses TypeScript entity globs when running from src via ts-node', () => {
    expect(buildGlobPaths('/app/src/database', '.ts').entities).toEqual([
      '/app/src/**/*.entity.ts',
    ]);
  });

  it('uses JavaScript entity globs when running from the compiled dist tree', () => {
    expect(buildGlobPaths('/app/dist/database', '.js').entities).toEqual([
      '/app/dist/**/*.entity.js',
    ]);
  });

  it('never points at src/ when the CLI runs from dist', () => {
    const { entities, migrations } = buildGlobPaths(
      '/app/dist/database',
      '.js',
    );

    expect(
      [...entities, ...migrations].some((glob) => glob.includes('src/')),
    ).toBe(false);
  });

  it('returns no migration paths when the migrations directory is absent', () => {
    expect(buildGlobPaths('/srv/app/dist/database', '.js').migrations).toEqual([]);
  });

  it('never includes *.spec.ts in the migrations list', () => {
    const { migrations } = buildGlobPaths(__dirname, '.ts');

    expect(migrations.length).toBeGreaterThan(0);
    expect(
      migrations.some((file) =>
        file.endsWith('20261017001000-DropPasswordHash.ts'),
      ),
    ).toBe(true);
    expect(migrations.some((file) => file.endsWith('.spec.ts'))).toBe(false);
  });
});

describe('AppDataSource options', () => {
  it('uses only the computed globs for entities and migrations', () => {
    const expected = buildGlobPaths(__dirname, '.ts');

    expect(AppDataSource.options.entities).toEqual(expected.entities);
    expect(AppDataSource.options.migrations).toEqual(expected.migrations);
  });
});
