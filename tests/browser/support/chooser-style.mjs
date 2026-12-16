import { expect } from "@playwright/test";

/** Assert the server-selected colors and the keyboard focus of the SSR row. */
export async function assertChooserStyle(
  page,
  button,
  { foreground, focus, background = "rgb(255, 255, 255)" },
) {
  await expect(page.locator('html[data-hc-theme="certified"]')).toHaveCount(1);
  await expect(button).toHaveClass(/\baccount-choice\b/);
  await expect(button).toHaveCSS("background-color", background);
  await expect(button).toHaveCSS("color", foreground);
  const avatar = button.locator('[role="img"]');
  await expect(avatar).toHaveCount(1);
  for (const className of [
    "inline-flex",
    "h-6",
    "w-6",
    "bg-panel",
    "bg-linear-to-b",
    "from-fill-subtle",
    "to-fill-subtle",
    "text-ink",
  ]) {
    await expect(avatar).toHaveClass(
      new RegExp(`(?:^|\\s)${className}(?:\\s|$)`),
    );
  }
  // Grid items are blockified: inline-flex computes to flex here.
  await expect(avatar).toHaveCSS("display", "flex");
  await expect(avatar).toHaveCSS("width", "24px");
  await expect(avatar).toHaveCSS("height", "24px");
  await expect(avatar).toHaveCSS("border-top-style", "solid");
  await expect(avatar).toHaveCSS("border-top-width", "1px");
  // The avatar paints the subtle fill as a gradient over the panel color.
  const colors = await avatar.evaluate((element) => {
    const style = getComputedStyle(element);
    const ink = style.getPropertyValue("--hc-text-ink").trim();
    const fill = style.getPropertyValue("--hc-fill-subtle").trim();
    const probe = document.createElement("span");
    probe.style.color = "var(--hc-text-ink)";
    probe.style.backgroundColor = "var(--hc-fill-subtle)";
    probe.style.borderTopColor = "var(--hc-surface-panel)";
    element.append(probe);
    const expected = getComputedStyle(probe);
    const result = {
      ink,
      fill,
      actualColor: style.color,
      actualBackground: style.backgroundColor,
      actualImage: style.backgroundImage,
      expectedColor: expected.color,
      expectedFill: expected.backgroundColor,
      expectedPanel: expected.borderTopColor,
    };
    probe.remove();
    return result;
  });
  expect(colors.ink).not.toBe("");
  expect(colors.fill).not.toBe("");
  expect(colors.actualColor).toBe(colors.expectedColor);
  expect(colors.actualBackground).toBe(colors.expectedPanel);
  expect(colors.actualImage).toContain("linear-gradient");
  expect(colors.actualImage).toContain(colors.expectedFill);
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
