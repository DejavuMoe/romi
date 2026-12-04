import { defineConfig } from '@playwright/test'

// A count ("6") or a share of the cores ("75%").
const asked = process.env.ROMI_E2E_WORKERS
const workers = asked ? (/^\d+$/.test(asked) ? Number(asked) : asked) : process.env.CI ? 1 : '100%'

export default defineConfig({
  testDir: './e2e',
  // Every test owns its Hub, database and loopback port, so no test depends on
  // another and they run side by side: one worker per core locally, which is
  // where the time stops falling. CI keeps one worker on each of its small
  // runners and splits the suite into shards instead. ROMI_E2E_WORKERS
  // overrides either.
  workers,
  // Tests, not files, are the unit both of a worker's queue and of a CI shard.
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  // A terminal and the CI log get a line per test. Piped output gets a character
  // per test and then only the failures, each with its error, its Hub log and
  // the paths of its screenshot and page snapshot.
  reporter: [[process.env.CI || process.stdout.isTTY ? 'list' : 'dot'], ['html', { open: 'never' }]],
  use: {
    browserName: 'chromium',
    // The interface follows the browser language; the tests read its Chinese
    // source text, so they state the language rather than inherit the runner's.
    locale: 'zh-CN',
    screenshot: 'only-on-failure',
    // Traces contain session cookies. Publish screenshots and redacted Hub logs
    // instead of recording credentials in network traces or storage state.
    trace: 'off',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 900 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
})
