import { expect } from "@playwright/test";

/**
 * Assert the palette the server selected for one chooser row, and its
 * keyboard focus. A row is drawn in the palette's `foreground` color over a
 * tint of that same color at 2% alpha, with the placeholder disc (no avatar)
 * in the palette's `muted` color; the focus ring is the palette's `focus`
 * color.
 */
export async function assertChooserStyle(
  page,
  button,
  { foreground, focus, muted },
) {
  await expect(page.locator('html[data-hc-theme="certified"]')).toHaveCount(1);
  await expect(button).toHaveClass(/\baccount-choice\b/);
  await expect(button).toHaveCSS("color", foreground);
  const channels = (value) => value.map(Number);
  const [red, green, blue] = channels(foreground.match(/\d+/g));
  const tint = await button.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  // The tint follows the palette because it is derived from the row's own
  // text color, not written as a fixed value.
  const parts = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+) \/ ([\d.]+)\)$/.exec(
    tint,
  );
  expect(parts, `row tint ${tint}`).not.toBeNull();
  const [tintRed, tintGreen, tintBlue, alpha] = channels(parts.slice(1));
  expect(
    [tintRed, tintGreen, tintBlue].map((value) => Math.round(value * 255)),
  ).toEqual([red, green, blue]);
  expect(alpha).toBeCloseTo(0.02, 4);
  // The reference's placeholder disc stands in for an avatar on sign-in.
  const media = button.locator(".account-row-media");
  await expect(media).toHaveCSS("border-radius", "50%");
  await expect(media).toHaveCSS("color", muted);
  const disc = await media.boundingBox();
  expect(disc).not.toBeNull();
  expect(Math.round(disc.width)).toBe(48);
  expect(Math.round(disc.height)).toBe(48);
  await expect(media.locator('[role="img"]')).toBeHidden();
  await expect(media.locator(".account-row-icon")).toBeVisible();

  for (
    let tab = 0;
    tab < 20 &&
    !(await button.evaluate((element) => element === document.activeElement));
    tab++
  )
    await page.keyboard.press("Tab");
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS("outline-style", "solid");
  await expect(button).toHaveCSS("outline-color", focus);
}
