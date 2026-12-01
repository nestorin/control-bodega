import { expect, test } from "@playwright/test";

test.describe("Second Brain fixture vault", () => {
  test("creates a project, records a dependency, and unlocks dependent work", async ({ page }) => {
    await page.goto("/second-brain/fixture");

    await page.getByRole("button", { name: "New project" }).click();
    await page.getByLabel("Project name").fill("Recover local index");
    await page.getByLabel("Outcome").fill("Prove the local unlock path");
    await page.getByRole("button", { name: "Save project" }).click();

    await page.getByRole("button", { name: "Add fixture activities" }).click();
    await page.getByRole("button", { name: "Add blocking dependency" }).click();
    await expect(page.getByText("Blocked by: Capture fixture evidence")).toBeVisible();

    await page.getByRole("button", { name: "Complete fixture predecessor" }).click();
    await expect(
      page
        .getByRole("region", { name: "Activity board" })
        .getByText("Run recovery verification")
        .locator(".."),
    ).toContainText("Ready");
  });
});
