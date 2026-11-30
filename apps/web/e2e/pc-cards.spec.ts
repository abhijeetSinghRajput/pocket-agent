import { expect, test, type Locator } from '@playwright/test';
import { addFakePc, registerViaApi } from './helpers';

/** The height of a PC card's agent panel (the part that slides open and shut). */
const panelHeight = async (card: Locator) =>
  (await card.locator('[id$="-agents"]').boundingBox())?.height ?? 0;

// A user of their own: how many PCs they have is what these tests are about.
test.use({ storageState: { cookies: [], origins: [] } });

test('one PC opens on its agents; several are closed until one is tapped', async ({ page }) => {
  await registerViaApi(page.request);
  await addFakePc(page.request, 'First PC');
  await page.goto('/agents');
  await page.getByRole('tab', { name: 'Connected' }).click();

  // One PC: open, with its agents; tapping it closes it.
  const first = page.getByRole('region', { name: 'First PC' });
  const firstToggle = first.getByTestId('pc-card-toggle');
  await expect(firstToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(first.getByTestId('connected-claude-code')).toBeVisible();
  await firstToggle.click();
  await expect(firstToggle).toHaveAttribute('aria-expanded', 'false');
  // Closed: the panel under it has slid shut (no height left to show its agents).
  await expect.poll(() => panelHeight(first)).toBeLessThan(2);

  // Two PCs: both closed; tapping one opens only that one.
  await addFakePc(page.request, 'Second PC');
  await page.reload();
  await page.getByRole('tab', { name: 'Connected' }).click();
  const toggles = page.getByTestId('pc-card-toggle');
  await expect(toggles).toHaveCount(2);
  await expect(toggles.nth(0)).toHaveAttribute('aria-expanded', 'false');
  await expect(toggles.nth(1)).toHaveAttribute('aria-expanded', 'false');
  const second = page.getByRole('region', { name: 'Second PC' });
  await second.getByTestId('pc-card-toggle').click();
  // The small marks fly into the list's marks: copies in flight now, gone once they land.
  expect(await page.evaluate(() => document.querySelectorAll('body > .agent-ink').length)).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => document.querySelectorAll('body > .agent-ink').length)).toBe(0);
  await expect(second.locator('[data-mark-big="claude-code"]')).toHaveCSS('visibility', 'visible');
  await expect(second.getByTestId('pc-card-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(second.getByTestId('connected-claude-code')).toBeVisible();
  await expect.poll(() => panelHeight(second)).toBeGreaterThan(40);
  await expect(first.getByTestId('pc-card-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(() => panelHeight(first)).toBeLessThan(2);
});
