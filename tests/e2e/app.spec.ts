import { expect, test } from 'playwright/test';
import { readFileSync } from 'node:fs';
import type { ForecastLocation } from '../../src/config/locationTypes';
import { FIXTURE_NOW_ISO, mockForecastWorker, mockInitializingForecastWorker } from './forecastFixture';

const LOCATIONS = JSON.parse(
  readFileSync(new URL('../../src/config/locations.json', import.meta.url), 'utf8'),
) as ForecastLocation[];
const DEFAULT_LOCATION = LOCATIONS[0];
const READY_LOCATION = LOCATIONS.find(({ id }) => id === 'vejle');
if (!DEFAULT_LOCATION || !READY_LOCATION) {
  throw new Error('E2E location fixtures require a default location and Vejle');
}
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test.beforeEach(async ({ page }) => {
  // Each Playwright test already receives a fresh isolated context. Freezing
  // page time keeps "now", cache-age copy, and planner rows deterministic while
  // still allowing timers and the refresh spinner to advance normally.
  await page.clock.setFixedTime(new Date(FIXTURE_NOW_ISO));
});

test('critical controls work in the production bundle', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chromium');
  const mock = await mockForecastWorker(page);
  const runtimeErrors: string[] = [];
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text());
  });

  await page.goto('./');

  await expect(page.getByRole('heading', { name: /FRANK — Fjord Risk Assessment/ })).toBeVisible();
  await expect(page.locator('.location-switcher-btn')).toContainText('Horsens');
  await expect(page.getByRole('button', { name: 'Opdater prognosen' })).toBeVisible();

  await page.getByRole('button', { name: 'Skift til engelsk' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('button', { name: 'Refresh forecast' })).toBeVisible();

  // A first visit starts on the most cautious judged profile: FRANK has to
  // guess, and the guess that is wrong sends somebody home rather than onto the
  // water. Prove that, then move to Medium for the planner checks below.
  const beginnerMode = page.getByRole('radio', { name: 'Chill' });
  await expect(beginnerMode).toHaveAttribute('aria-checked', 'true');
  const weatherOnly = page.getByRole('button', { name: 'Weather only — turn off all your limits' });
  await expect(weatherOnly).toHaveAttribute('aria-pressed', 'false');
  await weatherOnly.click();
  await expect(page.locator('.snapshot')).not.toContainText('Gusts not included in verdict');
  const intermediateMode = page.getByRole('radio', { name: 'Medium' });
  await intermediateMode.click();
  await expect(intermediateMode).toHaveAttribute('aria-checked', 'true');

  const refreshButton = page.getByRole('button', { name: 'Refresh forecast' });
  await expect(refreshButton).toHaveAttribute('aria-disabled', 'false');
  const refreshesBeforeClick = mock.requests.length;
  await refreshButton.click();
  await expect.poll(() => mock.requests.length).toBe(refreshesBeforeClick + 1);
  expect(mock.requests.at(-1)?.searchParams.has('refresh')).toBe(false);
  await expect(refreshButton).toBeFocused();

  const calendarButton = page.getByRole('button', { name: 'Calendar' });
  await calendarButton.click();
  await expect(calendarButton).toHaveAttribute('aria-pressed', 'true');
  const calendar = page.getByRole('list', { name: /Launch windows by day/ });
  await expect(calendar).toBeVisible();
  await calendar.getByRole('button').first().click();
  await expect(page.locator('.calendar-view').getByRole('status')).toContainText('Selected window');

  const manualButton = page.getByRole('button', { name: 'How FRANK Decides' });
  await manualButton.click();
  const dialog = page.getByRole('dialog', { name: 'HOW FRANK DECIDES' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(manualButton).toBeFocused();

  expect(runtimeErrors).toEqual([]);
});

test('the empty-window link returns to the selected explanation without changing the hour', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'service-worker-chromium');
  await mockForecastWorker(page);
  await page.goto('./');
  await page.getByRole('button', { name: 'Skift til engelsk' }).click();
  await page.locator('.collapse-title-btn').click();
  // The fixture is 17°C throughout. A boundary of 18°C leaves no qualifying
  // windows, so the real empty-state branch renders without mocking the UI.
  const increase = page.getByRole('button', { name: 'Increase water temperature check boundary', exact: true });
  for (let i = 0; i < 3; i++) await increase.click();
  await page.locator('.timeline-overlay-cell').nth(2).click();
  const selected = page.locator('.timeline-overlay-cell.is-selected');
  const selectedLabel = await selected.getAttribute('aria-label');
  const explanation = page.locator('#forecast-explanation');
  const explanationText = await explanation.innerText();
  const link = page.getByRole('link', { name: 'Open an hour', exact: true });
  await expect(link).toBeVisible();

  // Keyboard activation must move focus as well as scroll. Repeating the
  // same fragment link after scrolling away must still reveal the reasons.
  await link.focus();
  await link.press('Enter');
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(explanation).toBeFocused();
    await expect(explanation).toBeInViewport();
    await expect(selected).toHaveAttribute('aria-label', selectedLabel!);
    await expect(explanation).toHaveText(explanationText, { useInnerText: true });
    if (attempt === 0) {
      await link.scrollIntoViewIfNeeded();
      await link.click();
    }
  }
});

test('language and location choices survive their reload paths', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chromium');
  const mock = await mockForecastWorker(page);

  await page.goto('./');
  await expect(page.locator('.app-footer')).toBeVisible();

  await page.getByRole('button', { name: 'Skift til engelsk' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('button', { name: 'Refresh forecast' })).toBeVisible();

  await page.locator('.location-switcher-btn').click();
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.getByRole('menuitem', { name: 'Vejle Fjord' }).click(),
  ]);
  await expect(page.locator('.location-switcher-btn')).toContainText('Vejle');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect.poll(() => mock.requests.some((url) => url.pathname.endsWith('/forecast/vejle'))).toBe(true);

  await page.reload();
  await expect(page.locator('.location-switcher-btn')).toContainText('Vejle');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('the complete dashboard stays inside every supported viewport', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'service-worker-chromium');
  await mockForecastWorker(page);
  await page.goto('./');
  await expect(page.locator('.app-footer')).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });

  const headerTargets = await page.locator('.header-icon-btn').evaluateAll((buttons) => (
    buttons.map((button) => {
      const { width, height } = button.getBoundingClientRect();
      return { width, height };
    })
  ));
  expect(headerTargets.length).toBeGreaterThan(0);
  for (const target of headerTargets) {
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
  }

  // The glass carries exactly one line: FRANK's one-liner where there is room
  // for it, the verdict itself where there is not.
  const display = page.locator('.frank-display');
  await expect(display).toBeVisible();
  await expect(display.locator('.frank-display-text')).toBeVisible();
  const displayLayout = await display.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const phrase = element.querySelector<HTMLElement>('.frank-display-text');
    const phraseStyle = phrase ? getComputedStyle(phrase) : null;
    return {
      width: bounds.width,
      viewport: document.documentElement.clientWidth,
      text: phrase?.textContent?.trim() ?? '',
      clipped: phrase ? phrase.scrollWidth > phrase.clientWidth + 1 : true,
      animationName: phraseStyle?.animationName,
      whiteSpace: phraseStyle?.whiteSpace,
    };
  });
  // Neither a share of the viewport nor a stretch to fill: the glass is a SIZED
  // instrument, capped so the face and buttons keep their proportion of the row
  // (a share-of-viewport rule fails on a wider phone precisely because the cap
  // is working). What must hold everywhere is that it is big enough to read and
  // does not clip its own text.
  // A floor with margin, not a target: the longest verdict word is about 36px at
  // this size and the glass carries 16px of padding, so anything at or above 70
  // can render it. The assertion that actually matters is the clipping check
  // below - this only catches the glass collapsing entirely. Chosen after an
  // arbitrary 80 failed by one pixel under Playwright's isMobile rendering,
  // which reports narrower than the same viewport does normally.
  expect(displayLayout.width).toBeGreaterThanOrEqual(70);
  expect(displayLayout.text.length).toBeGreaterThan(0);
  expect(displayLayout.clipped).toBe(false);
  // The typing is driven in JS, not a CSS animation, and must never be one:
  // a marquee would make the reader wait to find out what the device says.
  expect(displayLayout.animationName).toBe('none');
  expect(displayLayout.whiteSpace).not.toBe('nowrap');

  const overflowPx = await page.evaluate(() => (
    Math.max(document.body.scrollWidth, document.documentElement.scrollWidth)
      - document.documentElement.clientWidth
  ));
  expect(overflowPx).toBeLessThanOrEqual(1);
});

test('the explicit safety verdict survives every phone breakpoint', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chromium');
  await mockForecastWorker(page);
  await page.goto('./');
  await expect(page.locator('.app-footer')).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });

  // The rule this test defends is unchanged: on a phone the verdict must be
  // readable in WORDS, never implied by a colour or hidden behind a screen
  // reader. What moved is where it is stated - the glass drops the one-liner at
  // these widths and shows the verdict itself. It was briefly repeated above the
  // reasons as well, which on a phone meant saying it twice on the screen with
  // least room to say anything, so the panel copy is gone and the glass is the
  // single place it appears.
  for (const width of [320, 384, 393, 480]) {
    await page.setViewportSize({ width, height: 900 });
    const display = page.locator('.frank-display');
    await expect(display, `status display at ${width}px`).toBeVisible();

    const verdictOnGlass = display.locator('.frank-display-text.is-verdict');
    await expect(verdictOnGlass, `verdict on the glass at ${width}px`).toBeVisible();
    const glassText = (await verdictOnGlass.textContent())?.trim() ?? '';
    expect(glassText.length, `verdict text at ${width}px`).toBeGreaterThan(0);

    // Legible, and not clipped by the housing it sits in.
    const shape = await display.evaluate((element) => {
      const phrase = element.querySelector<HTMLElement>('.frank-display-text');
      return {
        height: element.getBoundingClientRect().height,
        fontPx: phrase ? Number.parseFloat(getComputedStyle(phrase).fontSize) : 0,
        clipped: phrase ? phrase.scrollWidth > phrase.clientWidth + 1 : true,
      };
    });
    expect(shape.height, `display height at ${width}px`).toBeGreaterThanOrEqual(56);
    expect(shape.fontPx, `verdict size at ${width}px`).toBeGreaterThanOrEqual(14);
    expect(shape.clipped, `verdict clipped at ${width}px`).toBe(false);
  }

  const phoneOverflowPx = await page.evaluate(() => (
    Math.max(document.body.scrollWidth, document.documentElement.scrollWidth)
      - document.documentElement.clientWidth
  ));
  expect(phoneOverflowPx).toBeLessThanOrEqual(1);
});

test('enlarged phone text reflows without losing forecast column alignment or day selection', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chromium');
  await mockForecastWorker(page);
  await page.goto('./');
  await expect(page.locator('.snapshot-value').first()).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });

  // iPhone 12 and iPhone 15/Pixel 5 widths. Enlarge text itself, rather than
  // zooming a screenshot: the layout has to give the words additional room.
  for (const language of ['da', 'en']) {
    if (language === 'en') await page.getByRole('button', { name: 'Skift til engelsk' }).click();
    for (const width of [390, 393]) {
      await page.setViewportSize({ width, height: 852 });
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await expect.poll(() => page.locator('.timeline-block').first().evaluate(
        (element) => Math.round(element.getBoundingClientRect().width),
      )).toBe(88);

      const layout = await page.evaluate(() => {
        const bounds = (selector: string) => [...document.querySelectorAll(selector)].map((e) => e.getBoundingClientRect());
        const profiles = bounds('.frank-mode');
        const readings = bounds('.snapshot-cell');
        const rows = bounds('.meteogram-row');
        const labels = bounds('.timeline-legend-label');
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          profileRows: new Set(profiles.map((r) => Math.round(r.top))).size,
          readingsOverlap: readings.some((a, i) => readings.slice(i + 1).some((b) => (
            a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
          ))),
          rowAlignment: rows.map((r, i) => Math.abs(r.top - labels[i].top)),
          windCellHeight: document.querySelector('.meteogram-cell.tall')!.getBoundingClientRect().height,
          windRowHeight: document.querySelector('.meteogram-row.tall')!.getBoundingClientRect().height,
        };
      });
      expect(layout.overflow).toBeLessThanOrEqual(1);
      expect(layout.profileRows).toBe(2);
      expect(layout.readingsOverlap).toBe(false);
      expect(layout.rowAlignment.every((offset) => offset <= 1)).toBe(true);
      expect(Math.abs(layout.windCellHeight - layout.windRowHeight)).toBeLessThanOrEqual(1);

      const nextDay = page.locator('.day-tab-btn').nth(1);
      await nextDay.click();
      await expect(page.locator('.day-tab-btn.active')).toHaveText((await nextDay.textContent())!);
      await expect.poll(() => page.locator('.timeline-overlay-cell.is-selected').evaluate((selected) => {
        const column = selected.getBoundingClientRect();
        const viewport = selected.closest('.scrollable-timeline')!.getBoundingClientRect();
        return column.left >= viewport.left - 1 && column.right <= viewport.right + 1;
      })).toBe(true);

      await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
      await expect.poll(() => page.locator('.frank-mode').evaluateAll((buttons) => (
        new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size
      ))).toBe(1);
    }
  }
});

test('zero ready locations produce one calm app-wide preparation screen', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'service-worker-chromium');
  const mock = await mockInitializingForecastWorker(page);

  await page.goto('./');

  await expect(page.getByRole('heading', { name: 'Vejrudsigterne gøres klar' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('ingen komplet prognose');
  await expect(page.locator('.initialization-card')).not.toContainText('Horsens Fjord');
  await expect(page.locator('.initialization-card')).not.toContainText(/Næste tjek|10 min/);
  await expect(page.locator('.frank-device')).toHaveCount(0);
  await expect(page.locator('.timeline-slider-panel')).toHaveCount(0);
  await expect(page.locator('.location-switcher')).toHaveCount(0);
  await expect(page.locator('.initialization-ready-option')).toHaveCount(0);

  const retry = page.getByRole('button', { name: 'Tjek manuelt' });
  const retryShape = await retry.evaluate((button) => {
    const style = getComputedStyle(button);
    const bounds = button.getBoundingClientRect();
    return {
      width: bounds.width,
      height: bounds.height,
      radius: Number.parseFloat(style.borderRadius),
    };
  });
  expect(retryShape.width).toBeGreaterThan(retryShape.height * 2);
  expect(retryShape.height).toBeGreaterThanOrEqual(44);
  expect(retryShape.radius).toBeLessThanOrEqual(8);

  const skyMask = await page.locator('.pixel-sky').evaluate((sky) => {
    const style = getComputedStyle(sky);
    return style.maskImage || style.getPropertyValue('-webkit-mask-image');
  });
  expect(skyMask).toBe('none');

  const requestsBeforeRetry = mock.requests.length;
  await retry.click();
  await expect.poll(() => mock.requests.length).toBe(requestsBeforeRetry + 1);

  const overflowPx = await page.evaluate(() => (
    Math.max(document.body.scrollWidth, document.documentElement.scrollWidth)
      - document.documentElement.clientWidth
  ));
  expect(overflowPx).toBeLessThanOrEqual(1);
});

test('partial runtime recovery offers only locations with usable forecasts', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'service-worker-chromium');
  const mock = await mockInitializingForecastWorker(page, {
    availableLocationIds: [READY_LOCATION.id],
  });

  await page.goto('./');

  await expect(page.getByRole('heading', { name: `Prognosen for ${DEFAULT_LOCATION.areaName} gøres klar` })).toBeVisible();
  await expect(page.getByRole('status')).toContainText(`1 af ${LOCATIONS.length} områder`);
  await expect(page.locator('.initialization-ready-option')).toHaveCount(1);
  const readyButton = page.getByRole('button', {
    name: new RegExp(`${escapeRegExp(READY_LOCATION.areaName)}.*klar`),
  });
  await expect(readyButton).toBeVisible();
  for (const unavailable of LOCATIONS.filter(({ id }) => id !== READY_LOCATION.id)) {
    await expect(page.getByRole('button', {
      name: new RegExp(`${escapeRegExp(unavailable.areaName)}.*klar`),
    })).toHaveCount(0);
  }
  await expect(page.locator('.location-switcher')).toHaveCount(0);

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    readyButton.click(),
  ]);
  await expect(page.locator('.app-footer')).toBeVisible();
  await expect(page.locator('.location-switcher-btn')).toContainText(READY_LOCATION.name);
  await expect.poll(() => mock.requests.some((url) =>
    url.pathname.endsWith(`/forecast/${READY_LOCATION.id}`))).toBe(true);
});

test('an installed production shell reloads with the saved forecast offline', async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== 'service-worker-chromium');
  const mock = await mockForecastWorker(page);

  await page.goto('./');
  await expect(page.locator('.app-footer')).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });

  await expect.poll(() => page.evaluate(() => (
    Object.keys(localStorage).some((key) => key.startsWith('frank_weather_data_v2_'))
  ))).toBe(true);

  // The first load is not controlled, so its forecast request is intercepted.
  // Remove that route and go offline BEFORE the navigation that first becomes
  // controlled. Playwright cannot intercept traffic once a service worker owns
  // it; this order proves no controlled online request can escape to production.
  await mock.stop();

  await context.setOffline(true);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /FRANK — Fjord Risk Assessment/ })).toBeVisible();
    await expect(page.locator('.location-switcher-btn')).toContainText('Horsens');
    await expect(page.locator('.snapshot').getByText('18.0°C', { exact: true })).toBeVisible();
    await expect(page.locator('.app-footer')).toBeVisible();
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  } finally {
    await context.setOffline(false);
  }
});
