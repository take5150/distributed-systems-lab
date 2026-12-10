import { test, expect } from "@playwright/test";

test("注文・非同期請求・再接続・プロトコル比較", async ({ page, request }) => {
  const sku = "WEB-" + crypto.randomUUID().slice(0, 8).toUpperCase();
  expect(
    (
      await request.post("/api/products", {
        data: { sku, name: "E2E 商品", stock: 2 },
      })
    ).status(),
  ).toBe(201);
  await page.goto("/");
  await page.getByRole("button", { name: "注文・請求・通知" }).click();
  await page.getByLabel("商品", { exact: true }).selectOption(sku);
  await page.getByRole("button", { name: "注文を登録" }).click();
  const row = page.getByRole("row").filter({ hasText: sku });
  await expect(row).toContainText("completed", { timeout: 30000 });
  const id = await row.locator("td").first().innerText();
  await expect(
    page.getByText("invoices/" + id + ".pdf", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "通信検証" }).click();
  await page.getByLabel("注文 ID").fill(id);
  await page.getByRole("button", { name: "実行", exact: true }).click();
  await expect(page.locator(".result")).toContainText("Protobuf");
  await page.getByRole("button", { name: "切断して再接続" }).click();
  await expect(page.getByText("接続済み", { exact: true })).toBeVisible();
  await expect(async () => {
    await page.getByRole("button", { name: "ping を送る" }).click();
    await expect(page.getByText("pong · ping")).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10000 });
});

test("S3 アップロード・メタデータ・削除", async ({ page }) => {
  const name = "web-" + crypto.randomUUID() + ".txt";
  await page.goto("/");
  await page.getByRole("button", { name: "ファイル管理" }).click();
  await page
    .locator('input[type="file"]')
    .setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from("こんにちは"),
    });
  await page.getByRole("button", { name: "アップロード", exact: true }).click();
  const row = page
    .getByRole("row")
    .filter({ hasText: "uploads/" + name })
    .first();
  await row.getByRole("button", { name: "メタデータ" }).click();
  await expect(page.locator(".result")).toContainText("text/plain");
  page.once("dialog", (dialog) => dialog.accept());
  await row.getByRole("button", { name: "削除" }).click();
  await expect(page.locator(".result")).toHaveText("削除しました");
});
