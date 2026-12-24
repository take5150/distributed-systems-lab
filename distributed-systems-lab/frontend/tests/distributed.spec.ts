import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";

test("演習注文の受信と手動投影、実行中のソースを読む", async ({
  page,
  request,
}) => {
  const sku = "LEARN-" + crypto.randomUUID().slice(0, 8).toUpperCase();
  const created = await request.post("/api/products", {
    data: { sku, name: "投影テスト", stock: 1 },
  });
  expect(created.status()).toBe(201);
  await page.goto("/");
  await page.getByRole("navigation").getByRole("link", { name: "設計パターン演習" }).click();
  await page.getByRole("button", { name: "Inventory catalog DB", exact: true }).click();
  await expect(page.locator(".source")).toContainText("def Reserve(");
  await page.getByRole("button", { name: /SNS · dsl-events/ }).click();
  await expect(page.locator(".source")).toContainText("RawMessageDelivery");
  await page.getByRole("button", { name: /^billing Billing/ }).click();
  await expect(page.locator(".source")).toContainText("def bill(");
  await page.getByRole("button", { name: "consume", exact: true }).click();
  await expect(page.locator(".source")).toContainText("sqs.delete_message(");
  await page.getByLabel("商品", { exact: true }).selectOption(sku);
  await page.getByRole("button", { name: "演習注文を作成" }).click();
  const snapshots = page.locator(".snapshots");
  await expect(
    page.getByLabel("追跡する注文").locator("option:checked"),
  ).toContainText(sku);
  await expect(snapshots).toContainText("completed · v3", { timeout: 15000 });
  await expect(snapshots).toContainText("未反映");
  await expect(page.locator(".notice")).toContainText([/billing.completed/]);
  await page.getByRole("button", { name: "v1 を反映" }).click();
  await expect(snapshots).toContainText("accepted · v1");
  await page.getByRole("button", { name: "v3 を反映" }).click();
  await expect(snapshots).toContainText("一致");
  await page.getByRole("button", { name: "v1 を反映" }).click();
  await expect(page.getByRole("status")).toContainText("v3 を維持");
  await page.getByRole("button", { name: "CQRS", exact: true }).click();
  await page.getByRole("button", { name: "apply_projection" }).click();
  await expect(page.locator(".source")).toContainText(
    "order_view.version<excluded.version",
  );
  await page.setViewportSize({ width: 375, height: 800 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBeTruthy();
});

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
  await page.getByRole("navigation").getByRole("link", { name: "注文・請求・通知" }).click();
  await page.getByLabel("商品", { exact: true }).selectOption(sku);
  await page.getByRole("button", { name: "注文を登録" }).click();
  const row = page.getByRole("row").filter({ hasText: sku });
  await expect(row).toContainText("completed", { timeout: 30000 });
  const id = await row.locator("td").first().innerText();
  await expect(
    page.getByText("invoices/" + id + ".pdf", { exact: true }),
  ).toBeVisible();
  await page.getByRole("navigation").getByRole("link", { name: "通信検証" }).click();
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

test("S3 アップロード・ダウンロード・メタデータ・削除", async ({ page }) => {
  const name = "ブラウザ検証 " + crypto.randomUUID() + ".txt";
  const content = Buffer.from("こんにちは");
  await page.goto("/");
  await page.getByRole("navigation").getByRole("link", { name: "ファイル管理" }).click();
  await page
    .locator('input[type="file"]')
    .setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: content,
    });
  await page.getByRole("button", { name: "アップロード", exact: true }).click();
  const row = page
    .getByRole("row")
    .filter({ hasText: "uploads/" + name })
    .first();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    row.getByRole("link", { name: "ダウンロード" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(name);
  expect(await readFile(await download.path())).toEqual(content);
  await row.getByRole("button", { name: "メタデータ" }).click();
  await expect(page.locator(".result")).toContainText("text/plain");
  page.once("dialog", (dialog) => dialog.accept());
  await row.getByRole("button", { name: "削除" }).click();
  await expect(page.locator(".result")).toHaveText("削除しました");
});
