import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Run each test file in its own process: these tests mutate process.env heavily,
    // and sharing it in parallel would cause cross-test contamination.
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    // The environment hygiene every file needs, registered here so a new test
    // file cannot forget it (several files also import it directly; harmless).
    setupFiles: ['./test/setup.ts'],
    // A hung test fails in a minute instead of holding the suite (and CI) open.
    testTimeout: 60_000,
    coverage: {
      provider: 'v8',
      // Report even when tests fail: a red suite is exactly when the
      // baseline numbers are wanted.
      reportOnFailure: true,
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts', 'web/**/*.ts', 'web/**/*.tsx'],
      exclude: ['test/**'],
      // Baselines measured 2026-12-10 with "test:coverage" (src lines 88.8%,
      // web/** lines 11.5% — the .tsx pages have no tests yet — clean.ts
      // lines 95.8%), each threshold set 5 points below the measured value
      // so coverage only moves up. clean.ts is the XSS sanitizer and is
      // held to a higher line than the suite average.
      thresholds: {
        lines: 70,
        branches: 57,
        statements: 67,
        functions: 62,
        'web/lib/clean.ts': {
          lines: 90,
          branches: 76,
          statements: 85,
          functions: 88,
        },
      },
    },
  },
});
