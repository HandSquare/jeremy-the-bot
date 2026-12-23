import OpenAI from 'openai';
import { chromium } from 'playwright-core';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Chromium is installed as a system package via railpack.json aptPackages.
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const VIEWPORT = { width: 1280, height: 800 };
// How long to let the page load its CDNs and data before judging it.
const LOAD_TIMEOUT_MS = 20_000;
// Extra settle time after network idle, for charts/maps that render late.
const SETTLE_MS = 2_000;
// Keep the problem list short so the fix prompt stays focused.
const MAX_PROBLEMS = 15;

// Fake address the page is served at during the check. Real https origin so
// the page gets a Referer and the same CSP as production.
const CHECK_URL = 'https://jeremy-site-check.test/s/check';

const collectRuntimeProblems = async (
  html: string,
  csp: string
): Promise<{ problems: string[]; screenshot: Buffer }> => {
  const browser = await chromium.launch({
    executablePath: CHROMIUM_PATH,
    // --no-sandbox: containers lack the kernel features Chrome's sandbox
    // needs. --disable-dev-shm-usage: Railway's /dev/shm is tiny.
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`JS error: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push(`console error: ${m.text()}`);
    });
    page.on('requestfailed', (r) =>
      problems.push(`request failed: ${r.url()} (${r.failure()?.errorText})`)
    );
    page.on('response', (r) => {
      if (r.status() >= 400)
        problems.push(`HTTP ${r.status()} loading ${r.url()}`);
    });

    // Serve the page with production's headers, so the check sees exactly
    // what visitors see (e.g. sandbox effects on Referer and storage).
    await page.route(CHECK_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        headers: { 'Content-Security-Policy': csp },
        body: html,
      })
    );
    await page
      .goto(CHECK_URL, { waitUntil: 'networkidle', timeout: LOAD_TIMEOUT_MS })
      .catch((e) => problems.push(`page did not finish loading: ${e.message}`));
    await page.waitForTimeout(SETTLE_MS);
    const screenshot = await page.screenshot();
    return { problems, screenshot };
  } finally {
    await browser.close();
  }
};

// Renders the page exactly as visitors get it and returns a PNG, for link
// previews. Throws if Chromium can't run.
export const screenshotSite = async (
  html: string,
  csp: string
): Promise<Buffer> => (await collectRuntimeProblems(html, csp)).screenshot;

// Catches what doesn't throw: watermarked tiles, empty charts, stuck spinners.
const reviewScreenshot = async (screenshot: Buffer): Promise<string[]> => {
  const response = await openai.responses.create({
    model: 'gpt-5.4-mini',
    instructions:
      'You QA screenshots of small generated websites. Reply with ONLY JSON: {"problems": string[]}. ' +
      'List visible breakage: stuck "loading" text, empty charts or maps, missing map tiles, ' +
      '"API key required" or watermark tiles, error messages, unstyled or overlapping layout. ' +
      'Empty array if it looks fine. Do not critique design taste.',
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_image',
            image_url: `data:image/png;base64,${screenshot.toString('base64')}`,
            detail: 'auto',
          },
        ],
      },
    ],
  });
  const json = response.output_text.match(/\{[\s\S]*\}/)?.[0];
  const parsed = json ? JSON.parse(json) : { problems: [] };
  return (parsed.problems || []).map((p: string) => `looks broken: ${p}`);
};

// Loads the page in headless Chromium and returns problems found. Returns []
// if the browser itself can't run, so a broken checker never blocks a site.
const checkSite = async (html: string, csp: string): Promise<string[]> => {
  try {
    const { problems, screenshot } = await collectRuntimeProblems(html, csp);
    const visual = await reviewScreenshot(screenshot).catch((e) => {
      console.log('checkSite screenshot review error', e.message);
      return [];
    });
    return [...new Set([...problems, ...visual])].slice(0, MAX_PROBLEMS);
  } catch (e: any) {
    console.log('checkSite skipped:', e.message);
    return [];
  }
};

export default checkSite;
