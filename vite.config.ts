import { defineConfig } from 'vite-plus'

export default defineConfig({
  test: {
    // Each poll spawns the CLI, which takes about a second, so a poll waits up to 30 seconds.
    expect: { poll: { interval: 250, timeout: 30_000 } },
    globals: true,
    globalSetup: ['test/e2e/setup.ts'],
    hookTimeout: 300_000,
    include: ['test/e2e/**/*.test.ts'],
    // Each file drives Chromium and the CLI against one local stack, so two files run at once.
    maxWorkers: 2,
    testTimeout: 180_000,
  },
  lint: {
    ignorePatterns: ['dist/**', '.amp/**', '.proof/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {
    ignorePatterns: [
      '.agents/friction-log/**',
      '.amp/**',
      '.github/**',
      '.proof/**',
      'CHANGELOG.md',
      'dist/**',
    ],
    printWidth: 100,
    semi: false,
    singleQuote: true,
    sortPackageJson: false,
  },
})
