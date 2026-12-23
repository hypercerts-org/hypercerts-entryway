import { expect } from "@playwright/test";

/**
 * Check the native field used for standalone or protected mailbox proof. A
 * sign-in code is typed over a row of boxes, one per character, and placed by
 * padding and letter spacing; any other code field centers its text. Either
 * way the text is monospace.
 */
export async function assertCenteredMonospace(input) {
  await expect(input).toBeVisible();
  const family = await input.evaluate(
    (element) => getComputedStyle(element).fontFamily,
  );
  expect(family.toLowerCase()).toContain("monospace");
  const boxes = input.locator(
    "xpath=ancestor::*[contains(@class,'code-boxes')][1]",
  );
  if ((await boxes.count()) === 0) {
    await expect(input).toHaveCSS("text-align", "center");
    return;
  }
  const length = Number(await input.getAttribute("maxlength"));
  await expect(boxes.locator(".otp-cell")).toHaveCount(length);
}

const setText = (element, value) =>
  element.evaluate((target, text) => {
    target.textContent = text;
  }, value);

/**
 * Exercise long display text only on one chooser row; hidden DID fields and
 * authority are untouched. The row names the account "@handle" and, when the
 * chooser was given `email`, shows the address under it. A line too long for
 * the row is cut with an ellipsis inside the row, never past it, and the row
 * never widens the page.
 */
export async function assertChooserRowLayout(row, { handle, email }) {
  const name = row.locator(".account-row-handle");
  await expect(name).toHaveText(handle);
  expect(
    await name.evaluate(
      (element) => getComputedStyle(element, "::before").content,
    ),
  ).toBe('"@"');
  const lines = [name];
  if (email) {
    const address = row.locator(".account-row-email");
    await expect(address).toHaveText(email);
    lines.push(address);
  }
  const inside = (element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    const row = element.closest(".account-choice").getBoundingClientRect();
    return (
      style.whiteSpace === "nowrap" &&
      style.overflow === "hidden" &&
      style.textOverflow === "ellipsis" &&
      bounds.left >= row.left - 0.5 &&
      bounds.right <= row.right + 0.5 &&
      document.documentElement.scrollWidth <=
        document.documentElement.clientWidth
    );
  };
  for (const element of lines)
    expect(await element.evaluate(inside)).toBe(true);
  const long = [
    [name, `${"longidentity".repeat(5)}.example.test`],
    ...(email ? [[lines[1], `${"longaddress".repeat(6)}@example.test`]] : []),
  ];
  const original = [];
  try {
    for (const [element, value] of long) {
      original.push([element, await element.textContent()]);
      await setText(element, value);
      // Longer than its line, so the row shows an ellipsis rather than
      // letting the text run past the row.
      expect(
        await element.evaluate(
          (target) => target.scrollWidth > target.clientWidth,
        ),
      ).toBe(true);
      expect(await element.evaluate(inside)).toBe(true);
    }
  } finally {
    for (const [element, value] of original) await setText(element, value);
  }
}

/**
 * Exercise a very long handle and DID on the consent page, with its technical
 * details open: only displayed text changes, never the hidden fields. Nothing
 * may run past the viewport or widen the page.
 */
export async function assertConsentLongIdentity(page) {
  const account = page.locator(".consent-account");
  const details = page.locator("#consent-details");
  await expect(details).toBeVisible();
  const original = await account.textContent();
  await account.evaluate((element) => {
    element.textContent = `${"longidentity".repeat(5)}.example.test`;
  });
  await details.evaluate((element) => {
    const line = document.createElement("p");
    line.dataset.longIdentity = "";
    line.textContent = `did:web:${"longidentifier".repeat(9)}.example.test`;
    element.append(line);
  });
  try {
    const bounds = await page.evaluate(() => {
      const viewport = document.documentElement.clientWidth;
      const inside = (element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= -0.5 && rect.right <= viewport + 0.5;
      };
      const long = document.querySelector(
        "#consent-details [data-long-identity]",
      );
      const range = document.createRange();
      range.selectNodeContents(long);
      return {
        page: document.documentElement.scrollWidth <= viewport,
        account: inside(document.querySelector(".consent-account")),
        details:
          inside(document.querySelector("#consent-details")) &&
          document.querySelector("#consent-details").scrollWidth <=
            document.querySelector("#consent-details").clientWidth,
        line: [...range.getClientRects()].every(
          (rect) => rect.left >= -0.5 && rect.right <= viewport + 0.5,
        ),
      };
    });
    expect(bounds).toEqual({
      page: true,
      account: true,
      details: true,
      line: true,
    });
  } finally {
    await account.evaluate((element, text) => {
      element.textContent = text;
    }, original);
    await details.evaluate((element) =>
      element.querySelector("[data-long-identity]")?.remove(),
    );
  }
}
