import { expect, test } from "@playwright/test";

test("分散処理の5実験を実配送で比較", async ({ page }) => {
  test.skip(process.env.LAB_ISOLATED !== "1", "専用環境でのみ障害を注入");
  test.setTimeout(120_000);
  await page.goto("/#compare");
  const rows = page.locator(".comparisons tbody tr");
  async function run(label: string, count: number) {
    await page.getByRole("button", { name: new RegExp(label) }).click();
    await page.getByRole("button", { name: "比較を実行" }).click();
    await expect(page.getByRole("button", { name: "比較を実行" })).toBeEnabled({timeout: 45000});
    await expect(page.locator(".comparisons [role=alert]")).toHaveCount(0);
    await expect(rows).toHaveCount(count);
  }
  await run("応答消失", 2);
  for (const i of [0, 1]) {
    expect((await rows.nth(i).locator("td").allTextContents()).slice(-3)).toEqual(Array(3).fill(String(i + 1)));
  }
  await run("水平分散", 2);
  await expect(rows.locator("td:first-child")).toHaveText(["1", "3"]);
  await run("順序逆転", 3);
  await expect(rows.locator("td:last-child")).toHaveText(Array(3).fill("v3 · completed"));
  await run("障害の連鎖", 6);
  await expect(rows.locator("td:nth-child(3)")).toHaveText(["201","201","504","504","504","503"]);
  await expect(rows.locator("td:last-child")).toHaveText(Array(6).fill("completed"));
  await run("契約変更", 3);
  await expect(rows.last()).toContainText("未対応の版");
  await expect(rows.last().locator("td:last-child")).toContainText("受理");
});
