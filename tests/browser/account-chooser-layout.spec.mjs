import { expect, test } from "@playwright/test";
import { renderAccountChooser } from "#entryway-ssr/ui";
import { renderExperiencePage } from "../../dist/src/ui/experience.js";

for (const width of [320, 1440]) {
  test(`account chooser shows the full long DID inside each card at ${width}px`, async ({
    page,
  }) => {
    const accounts = [
      { did: `did:web:${"a".repeat(240)}`, handle: "owner.example.test" },
      { did: `did:web:${"b".repeat(240)}` },
    ].map((account) => ({ ...account, status: "active" }));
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
      const card = page.getByRole("button", {
        name: `Continue with this account: ${account.handle ?? account.did}, ${account.did}`,
        exact: true,
      });
      await expect(card.locator("small")).toHaveText(`${account.did} · active`);
      const identifiers = card.getByText(account.did, { exact: true });
      await expect(identifiers).toHaveCount(account.handle ? 1 : 2);
      for (const identifier of await identifiers.all()) {
        await expect(identifier).toBeVisible();
        expect(
          await identifier.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const lines = Array.from(range.getClientRects());
            const card = element
              .closest(".account-choice")
              .getBoundingClientRect();
            const identifier = element.getBoundingClientRect();
            // Measure the text fragments, not just the card or the button.
            return (
              lines.length > 1 &&
              lines.every(
                (line) =>
                  line.left >= card.left &&
                  line.right <= card.right &&
                  line.top >= identifier.top - 1 &&
                  line.bottom <= identifier.bottom + 1,
              )
            );
          }),
        ).toBe(true);
      }
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  });
}
