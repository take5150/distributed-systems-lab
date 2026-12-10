import { test, expect } from "@playwright/test";

test("依存先・AWS リソース・商品登録から削除まで", async ({
  page,
  request,
}) => {
  const sku = "UI-" + crypto.randomUUID().slice(0, 12).toUpperCase();
  await page.goto("/");
  await expect(page.getByText("8 / 8")).toBeVisible();
  await page.getByRole("button", { name: "AWS リソース" }).click();
  await expect(page.getByText("dsl-invoices")).toBeVisible();
  await page.getByRole("button", { name: "商品台帳" }).click();
  await page.getByLabel("SKU").fill(sku);
  await page.getByLabel("商品名").fill("ブラウザ検証");
  await page.getByLabel("在庫数").fill("3");
  try {
    await page.getByRole("button", { name: "保存" }).click();
    const row = page.getByRole("row").filter({ hasText: sku });
    await expect(row.getByText("ブラウザ検証")).toBeVisible();
    await row.getByRole("button", { name: "編集" }).click();
    await page.getByLabel("商品名").fill("編集済");
    await page.getByRole("button", { name: "保存" }).click();
    await expect(row.getByText("編集済")).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await row.getByRole("button", { name: "削除" }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await request.delete("/api/products/" + sku);
  }
  await page.setViewportSize({ width: 375, height: 800 });
  await page.getByRole("button", { name: "稼働状況" }).click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBeTruthy();
});

test("Swagger UI で商品登録 API の仕様を展開できる", async ({ page }) => {
  await page.goto("/docs");
  const operation = page
    .locator(".opblock-post")
    .filter({ hasText: "/api/products" });
  await operation.locator(".opblock-summary").click();
  await expect(
    operation.getByRole("button", { name: "Try it out" }),
  ).toBeVisible();
});
