import { chromium } from 'playwright-core';

/**
 * Start one headless browser for the real-browser UI gate (dispatch 82-B2).
 *
 * Only `playwright-core` is installed (devDependency, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1),
 * so there is no bundled Chromium: prefer an explicit `CA_BROWSER_CHANNEL` override,
 * then the registry executable, and fall back to the system Microsoft Edge headless.
 * Pattern follows session-workbench/tests/launch-chromium.mjs (read-only reference).
 */
export async function launchHeadlessBrowser() {
  const channel = process.env.CA_BROWSER_CHANNEL?.trim();
  if (channel) return chromium.launch({ channel, headless: true });
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    console.warn(`[verify:ui] bundled Chromium unavailable (${reason}); falling back to msedge`);
    return chromium.launch({ channel: 'msedge', headless: true });
  }
}