import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests for the counter example.
 *
 * `webServer` boots the real example (`npm run dev`: Hono on :3000, Rust WS
 * broker on :3001), so every test exercises the full stack: SSR -> client
 * connector -> WebSocket -> Rust broker -> LiveView handler -> differ -> patch.
 *
 * Prerequisite: `npm run build` at the repo root (native module, core, client).
 */
const PORT = 3000;
const isCI = !!process.env.CI;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  workers: isCI ? 2 : undefined,
  reporter: isCI
    ? [['github'], ['list'], ['html', { open: 'never' }]]
    : [['list'], ['html', { open: 'never' }]],
  timeout: 30_000,
  expect: { timeout: 5_000 },

  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },

  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // Local escape hatch for machines where `npx playwright install` can't
        // fetch the pinned build: PW_CHROMIUM_PATH=/usr/bin/chromium npm run test:e2e
        launchOptions: process.env.PW_CHROMIUM_PATH
          ? { executablePath: process.env.PW_CHROMIUM_PATH }
          : {}
      }
    }
  ],

  webServer: {
    command: 'npm run dev',
    url: `http://localhost:${PORT}/api/status`,
    reuseExistingServer: !isCI,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe'
  }
});
