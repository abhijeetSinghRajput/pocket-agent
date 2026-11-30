import { expect, test, type Page } from '@playwright/test';

const ROUTES = [
  { path: '/chat', heading: 'Chats' },
  { path: '/agents', heading: 'Agents' },
  { path: '/approvals', heading: 'Approvals' },
  { path: '/devices', heading: 'Devices' },
  { path: '/profile', heading: 'Profile' },
  { path: '/settings', heading: 'Profile' }, // old link: redirects to the profile
];

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

for (const { path, heading } of ROUTES) {
  test(`${path} renders without horizontal overflow`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    expect(errors).toEqual([]);
  });
}

test('sections show real (empty) data, never mock data', async ({ page }) => {
  await page.goto('/approvals');
  await expect(page.getByTestId('no-approvals')).toContainText('pocket-agent approvals enable');
  await expect(page.getByTestId('approval-card')).toHaveCount(0);
  await page.goto('/notifications');
  await expect(page.getByTestId('notification')).toHaveCount(0);
  // No placeholders remain: every section is backed by the real API.
  await page.goto('/profile');
  await expect(page.getByTestId('notification-settings')).toBeVisible();
  await expect(page.getByText(/Arrives in M\d/)).toHaveCount(0);
});

test('the profile shows real backend health', async ({ page }) => {
  await page.goto('/profile');
  const card = page.getByTestId('api-status');
  await expect(card.getByText('Operational')).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText('Database')).toBeVisible();
  await expect(card.getByText('Redis')).toBeVisible();
});

test('theme toggle switches between light and dark and persists', async ({ page, isMobile }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  // Phones have no bar on top (as in the app): the theme is set in Profile. Wider: the sidebar.
  await page.goto(isMobile ? '/profile' : '/chat');
  const html = page.locator('html');
  await expect(html).not.toHaveClass(/dark/);
  if (isMobile)
    await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name: 'Dark' }).click();
  else await page.getByTestId('theme-toggle').filter({ visible: true }).click();
  await expect(html).toHaveClass(/dark/);
  await page.reload();
  await expect(html).toHaveClass(/dark/);
});

test('pressing D toggles the theme, but not while typing', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/chat');
  const html = page.locator('html');
  await expect(page.getByRole('heading', { level: 1, name: 'Chats' })).toBeVisible();
  await expect(html).not.toHaveClass(/dark/);
  await page.keyboard.press('d');
  await expect(html).toHaveClass(/dark/);
  await page.getByLabel('Search sessions').fill('d');
  await expect(html).toHaveClass(/dark/);
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await page.keyboard.press('d');
  await expect(html).not.toHaveClass(/dark/);
});

test('a sound plays on a real tap, not when a touch turns into a scroll', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'touch only');
  // Counts the sounds started (the interface sounds are Web Audio).
  await page.addInitScript(() => {
    const w = window as unknown as { __sounds: number };
    w.__sounds = 0;
    const start = AudioScheduledSourceNode.prototype.start;
    AudioScheduledSourceNode.prototype.start = function (...args: Parameters<typeof start>) {
      w.__sounds++;
      return start.apply(this, args);
    };
  });
  await page.goto('/chat');
  const sounds = () => page.evaluate(() => (window as unknown as { __sounds: number }).__sounds);
  const tab = page.getByRole('tab', { name: 'Archived' });
  await expect(tab).toBeVisible();

  // Whatever plays while the page settles (the sound engine warming up) is not counted.
  await page.waitForTimeout(500);
  const before = await sounds();

  // A finger lands on the tab and the page scrolls instead: the browser cancels it, no click.
  const box = (await tab.boundingBox())!;
  await tab.dispatchEvent('pointerdown', {
    pointerType: 'touch',
    isPrimary: true,
    button: 0,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  });
  await tab.dispatchEvent('pointercancel', { pointerType: 'touch', isPrimary: true });
  await page.waitForTimeout(300);
  expect(await sounds()).toBe(before);

  // A real tap: a sound.
  await tab.tap();
  await expect.poll(sounds).toBeGreaterThan(before);
});
