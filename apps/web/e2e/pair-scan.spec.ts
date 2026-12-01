// Scanning the PC's QR code with the camera on the setup screen, in a browser without a built-in
// QR reader (Safari on iPhone, Firefox, Chrome on Windows): the camera is Chrome's fake one, showing
// a real pairing link's QR code (fixtures/pair-qr.mjpeg, made with the PC agent's own qrcode library).
import { expect, test } from '@playwright/test';
import path from 'node:path';
import { registerViaApi } from './helpers';

const FEED = path.resolve(import.meta.dirname, 'fixtures', 'pair-qr.mjpeg');

test.use({
  storageState: { cookies: [], origins: [] },
  permissions: ['camera'],
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${FEED}`,
    ],
  },
});

test('the setup screen scans the PC’s QR code with the camera, even without a built-in reader', async ({
  page,
}) => {
  // No BarcodeDetector: the scanner must read the frames itself.
  await page.addInitScript(() => {
    delete (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector;
  });
  await registerViaApi(page.request, 'Scan E2E');
  await page.goto('/chat');
  await page.getByTestId('onboarding-connect').click();
  await page.getByTestId('scan-pc').click();
  const scanner = page.getByTestId('pair-scanner');
  await expect(scanner).toBeVisible();
  // The link in the code was read from the camera and looked up (it names no real request).
  await expect(scanner).toContainText(/isn’t valid any more/, { timeout: 20_000 });
});
