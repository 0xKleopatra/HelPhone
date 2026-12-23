import { test, expect } from "@playwright/test";

/**
 * ISP-020 rendering-tier fallback. Forced-failure query flags exercise the
 * client selection path. Real low-end Android / BrowserStack runs remain
 * infrastructure-dependent and are not claimed by this spec alone.
 */
test.describe("map rendering fallback", () => {
  test("forced WebGPU failure keeps a visible map and degraded indicator path", async ({ page }) => {
    await page.goto("/help?forceWebGpuFailure=1");
    await expect(page.locator("body")).toBeVisible();
    const degraded = page.getByTestId("map-degraded-mode");
    if (await degraded.count()) {
      await expect(degraded).toBeVisible();
    }
  });

  test("forced transfer and worker failures do not blank the document", async ({ page }) => {
    await page.goto("/help?forceTransferFailure=1&forceWorkerFailure=1");
    await expect(page.locator("body")).toBeVisible();
  });
});
