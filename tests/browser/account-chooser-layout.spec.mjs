import { expect, test } from "@playwright/test";
import { renderAccountChooser } from "#entryway-ssr/ui";
import { renderExperiencePage } from "../../dist/src/ui/experience.js";

// A row names its account "@handle" and hides the DID that repeats it and an
// ordinary "active" status; any other status shows under the handle. An
// account without a handle is named by its DID, with the DID line kept. A name
// too long for the row is cut with an ellipsis inside the row and never widens
// the page, while the accessible name keeps the whole account and its status.
for (const width of [320, 1440]) {
  test(`account chooser keeps a long name inside its row and names the whole account at ${width}px`, async ({
    page,
  }) => {
    const accounts = [
      { did: `did:web:${"a".repeat(240)}`, handle: "owner.example.test" },
      { did: `did:web:${"b".repeat(240)}`, status: "deactivated" },
      {
        did: `did:web:${"c".repeat(240)}`,
        handle: "paused.example.test",
        status: "deactivated",
      },
    ].map((account) => ({ status: "active", ...account }));
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(
      renderExperiencePage({
        title: "Choose an account",
        policy: { layout: "standalone" },
        body: renderAccountChooser({
          accounts,
          action: "/auth/select",
          fields: [],
          prompt: "Choose the account to continue with.",
        }).body,
      }).html,
    );

    for (const account of accounts) {
      // A status other than active is part of the accessible name, so a
      // screen reader hears it before choosing the account.
      const status = account.status === "active" ? "" : `, ${account.status}`;
      const card = page.getByRole("button", {
        name: account.handle
          ? `Sign in as @${account.handle}${status}`
          : `Sign in as ${account.did}${status}`,
        exact: true,
      });
      await expect(card).toHaveCount(1);
      const name = card.locator("strong").first();
      await expect(name).toHaveText(account.handle ?? account.did);
      if (account.handle)
        // The "@" before a handle comes from the stylesheet; the text is the
        // bare handle, so the two never disagree.
        expect(
          await name.evaluate(
            (element) => getComputedStyle(element, "::before").content,
          ),
        ).toBe('"@"');
      const line = card.locator("small");
      if (account.handle && account.status === "active") {
        // An ordinary status and the DID behind a handle are not shown.
        await expect(line).toBeHidden();
      } else if (account.handle) {
        // Any other status is shown under the handle, without the DID.
        await expect(line).toBeVisible();
        // The stylesheet capitalizes the first letter of what is shown.
        await expect(line).toHaveText("Deactivated", { useInnerText: true });
        await expect(line.locator(".account-row-redundant")).toBeHidden();
      } else {
        await expect(line).toHaveText(`${account.did} · ${account.status}`);
      }
      // Measure the element's own lines, not just the card or the button.
      const fits = (element) => {
        const style = getComputedStyle(element);
        const card = element.closest(".account-choice").getBoundingClientRect();
        const within = (rect) =>
          rect.left >= card.left - 0.5 && rect.right <= card.right + 0.5;
        if (!within(element.getBoundingClientRect())) return false;
        if (style.whiteSpace === "nowrap")
          // A long name is cut with an ellipsis instead of running past the
          // row.
          return (
            style.overflow === "hidden" && style.textOverflow === "ellipsis"
          );
        // The DID line of a DID-named account wraps, every line inside the
        // row, so the whole DID can be read.
        const range = document.createRange();
        range.selectNodeContents(element);
        const lines = [...range.getClientRects()];
        return (
          lines.length > 1 &&
          lines.every(within) &&
          element.scrollWidth <= element.clientWidth
        );
      };
      expect(await name.evaluate(fits)).toBe(true);
      const didLine = card.locator("small");
      if (!account.handle) {
        await expect(didLine).toBeVisible();
        expect(await didLine.evaluate(fits)).toBe(true);
      }
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  });
}
