import { expect, test } from "@playwright/test";

test.beforeEach(async ({ context }) => {
  await context.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = path === "/api/health/ready" ? { checks: {} }
      : path === "/api/resources" ? {
          buckets: [], topics: [], queues: [],
          http: { success: 0, errors: 0, average_ms: 0 },
        } : [];
    return route.fulfill({ json });
  });
});

test("画面の URL、再読み込み、履歴と別タブ", async ({ page, context }) => {
  await page.goto("/#unknown");
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link")).toHaveCount(10);
  await expect(nav.locator('[aria-current="page"]')).toHaveText(/稼働状況/);
  const aws = nav.getByRole("link", { name: "AWS リソース" });
  await expect(aws).toHaveAttribute("href", "#aws");
  const opened = context.waitForEvent("page");
  await aws.click({ modifiers: ["ControlOrMeta"] });
  const tab = await opened;
  await expect(tab).toHaveTitle(/^AWS リソース/);
  await tab.close();
  await expect(page).toHaveURL(/#unknown$/);
  const hint = page.waitForEvent("popup");
  await page.getByRole("link", { name: /AWS リソース *を新しいタブ/ }).click();
  const related = await hint;
  await expect(related).toHaveURL(/#aws$/);
  await related.close();
  await page.getByRole("link", { name: /リソース一覧/ }).click();
  await expect(aws).toHaveAttribute("aria-current", "page");
  await nav.getByRole("link", { name: "商品台帳" }).click();
  await expect(page).toHaveURL(/#catalog$/);
  await page.reload();
  await expect(page).toHaveTitle(/^商品台帳/);
  await page.goBack();
  await expect(page).toHaveTitle(/^AWS リソース/);
  await page.goForward();
  await expect(page).toHaveTitle(/^商品台帳/);
});

for (const width of [1280, 375]) {
  test(`スクロール中もメニューを表示（幅 ${width}px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 480 });
    await page.goto("/");
    await expect(page.getByRole("navigation")).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect(page.locator("aside")).toBeInViewport({ ratio: 0.99 });
    await page.getByRole("navigation").getByRole("link", { name: "AWS リソース" }).click();
    await expect(page).toHaveTitle(/^AWS リソース/);
    await expect(page.locator("nav [aria-current]")).toBeInViewport();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  });
}

test("イベントごとの配送先、本文、再生と購読先なしの表示", async ({ page }) => {
  await page.goto("/#flow");
  await page.getByRole("button", { name: "イベント別" }).click();
  const active = page.locator(".route.active");
  await expect(active).toHaveCount(3);
  await expect(page.locator(".flow pre")).toContainText('"status": "accepted"');
  await page.getByRole("button", { name: /請求成功/ }).click();
  await expect(active).toHaveText([/notification/, /order-results/, /inventory-saga/]);
  await expect(page.locator(".flow pre")).toContainText("invoices/ORD-1042.pdf");
  await page.getByRole("button", { name: /ファイル作成/ }).click();
  await expect(active).toHaveText([/file-events/]);
  await expect(page.locator(".flow pre")).toContainText("Records");
  await page.getByRole("button", { name: /再生/ }).click();
  await expect.poll(() => page.locator(".delivery").evaluate(
    el => el.getAnimations({ subtree: true }).length
  )).toBeGreaterThan(0);
  await page.getByRole("combobox", { name: "イベント" }).selectOption({ label: "inventory.changed · 商品登録・更新" });
  await expect(active).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("購読条件に一致するキューがない");
  await page.setViewportSize({ width: 375, height: 760 });
  await page.getByRole("button", { name: /注文受付/ }).click();
  await expect(active).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});

for (const width of [1280, 375]) {
  test(`動きを減らす設定でも手動再生で封筒が画面内を移動する（幅 ${width}px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/#flow");
    await page.getByRole("button", { name: "イベント別" }).click();
    const packet = page.locator(".active .packet").first();
    await expect(packet).toHaveCSS("animation-play-state", "paused");
    await page.getByRole("button", { name: "↻ 再生" }).click();
    await expect(page.locator(".broker")).toBeInViewport();
    await expect(packet).toBeInViewport();
    await expect(packet).toHaveCSS("opacity", "1");
    const start = await packet.evaluate(el => el.getBoundingClientRect().x);
    await expect.poll(() => packet.evaluate(el => el.getBoundingClientRect().x),
      { intervals: [100], timeout: 1500 }).toBeGreaterThan(start + 4);
    await page.getByRole("button", { name: "一時停止" }).click();
    await expect(packet).toHaveCSS("animation-play-state", "paused");
  });
}

for (const saga of ["orchestration", "choreography"]) {
  for (const [scenario, finalState] of Object.entries({
    failed: "compensated", success: "completed", cancel: "cancelled", rejected: "rejected",
  })) {
    test(`シナリオと DB の変更 · ${scenario} · ${saga}`, async ({ page }) => {
      await page.goto("/#flow");
      await page.getByRole("button", { name: /シナリオ別/ }).click();
      await page.getByLabel("シナリオ").selectOption(scenario);
      await page.getByLabel("サーガタイプ").selectOption(saga);
      const steps = page.locator(".timeline");
      const db = page.locator(".changes");
      const message = async () => JSON.parse(await page.locator(".scenario pre").innerText());
      await expect(db).toContainText("reserving");
      expect((await message()).saga).toBe(saga);
      const step = (name: string) => steps.getByRole("button", { name: "· " + name });
      if (scenario === "rejected") {
        await expect(step("order.created")).toHaveCount(0);
      } else {
        await step("Reserve").click();
        await expect(db).toContainText("12 → 11");
        await step("order.created").click();
        const created = await message();
        expect(created.data.saga).toBe(saga);
        await expect(db.locator(".same-event")).toHaveText([created.event_id, created.event_id]);
        if (scenario !== "cancel") {
          await step(scenario === "success" ? "billing.completed" : "billing.failed").click();
          const billing = await message();
          expect(billing.event_id).not.toBe(created.event_id);
          await expect(db.locator("article").filter({ hasText: "billing.invoices" })).toContainText(created.event_id);
        }
        if (scenario === "success") {
          await expect(db).toContainText("false → true");
          await step("s3:ObjectCreated").click();
          await expect(db).toContainText("files.file_events");
        } else {
          await expect(step("Release").filter({ hasText: /· Release$/ })).toHaveCount(
            saga === "orchestration" || scenario === "cancel" ? 1 : 0);
          await step("inventory.released").click();
          await expect(db).toContainText("11 → 12");
        }
      }
      await steps.getByRole("button").last().click();
      const { data } = await message();
      expect(data.status).toBe(finalState);
      expect(data.version).toBe(scenario === "rejected" ? 1 :
        scenario === "failed" && saga === "choreography" ? 4 : 3);
      await expect(db).toContainText("orders.order_view");
    });
  }
}

test("シナリオの連続再生、停止、スマホ表示", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto("/#flow");
  await page.getByRole("button", { name: /シナリオ別/ }).click();
  await page.getByLabel("シナリオ").selectOption("rejected");
  await page.getByRole("button", { name: /連続再生/ }).click();
  await expect(page.locator(".network")).toBeInViewport();
  const timer = page.locator(".scene-time");
  await timer.evaluate(el => el.getAnimations()[0].finish());
  await expect(page.locator(".playbar")).toContainText("Reserve");
  await page.getByRole("button", { name: "一時停止" }).click();
  await expect(timer).toHaveCSS("animation-play-state", "paused");
  await page.getByRole("button", { name: /連続再生/ }).click();
  await timer.evaluate(el => el.getAnimations()[0].finish());
  await expect(page.locator(".playbar")).toContainText("order.rejected");
  await timer.evaluate(el => el.getAnimations()[0].finish());
  await expect(page.getByRole("button", { name: "最初から再生" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});

test("連続再生で DB の新しい値を表示し、実時間で次のステップに進む", async ({ page }) => {
  test.setTimeout(20000);
  await page.goto("/#flow");
  await page.getByRole("button", { name: /シナリオ別/ }).click();
  await page.getByRole("button", { name: /連続再生/ }).click();
  const status = page.locator(".network .Order .db-state");
  await expect(status).toBeInViewport();
  await expect(status).toContainText("受付待ち");
  await expect(status).toContainText("reserving");
  await expect(status).toHaveAttribute("data-changed", "true");
  const response = page.locator('.network .envelope[data-reply="true"]:visible');
  await expect(response).toBeVisible();
  const start = await response.evaluate(el => el.getBoundingClientRect().x);
  await expect.poll(() => response.evaluate(el => el.getBoundingClientRect().x),
    { intervals: [100] }).toBeLessThan(start - 30);
  await expect(page.locator(".playbar")).toContainText("Reserve", { timeout: 9000 });
  await expect(page.locator(".changes")).toContainText("12 → 11");
});

test("全体図の配置と累積状態を維持し、補償経路を同じ位置で比較する", async ({ page }) => {
  await page.goto("/#flow");
  const map = page.locator(".network");
  const order = map.locator(".Order");
  const inventory = map.locator(".Inventory");
  await expect(map.locator(".service")).toHaveCount(5);
  await expect(map.locator(".subscriptions span")).toHaveCount(6);
  await page.locator(".timeline").getByRole("button", { name: /billing.failed/ }).click();
  await expect(map).toBeInViewport({ ratio: 0.99 });
  await expect(map.locator(".receiving")).toHaveCount(3);
  await expect(inventory).toContainText("11 点");
  const box = await order.boundingBox();
  await page.getByRole("button", { name: /次へ/ }).click();
  await expect(page.locator(".playbar")).toContainText("Release");
  await expect(map.locator(".Billing")).toContainText("failed");
  await page.getByRole("button", { name: "Choreography で比較" }).click();
  await expect(order).toContainText("compensating");
  await expect(page.locator(".playbar")).toContainText("order.compensating");
  await page.getByRole("button", { name: /次へ/ }).click();
  await expect(inventory).toContainText("12 点");
  await expect(inventory).toContainText("解除済み");
  expect(await order.boundingBox()).toEqual(box);
  await page.getByRole("button", { name: "JSON と照合" }).click();
  await expect(page.locator(".scenario pre")).toBeVisible();
  await expect(page.locator(".scenario pre")).toContainText("inventory.released");
  await page.getByRole("combobox", { name: "再生速度" }).selectOption("3.5");
  expect(await page.locator(".scene-time").evaluate(el => el.getAnimations()[0].playbackRate)).toBe(2);
});

test("拡大時の移動、停止、速度変更と SNS の分岐", async ({ page }) => {
  test.setTimeout(20000);
  await page.goto("/#flow");
  const board = page.locator(".network");
  const width = await board.evaluate(el => el.clientWidth);
  await page.locator(".timeline").getByRole("button", { name: /billing.failed/ }).click();
  await page.getByRole("button", { name: "拡大" }).click();
  expect(await board.evaluate(el => el.clientWidth)).toBeGreaterThan(width);
  await page.getByRole("button", { name: /連続再生/ }).click();
  const envelopes = board.locator(".envelope:visible");
  await expect(envelopes).toHaveCount(1);
  const x = () => envelopes.first().evaluate(el => el.getBoundingClientRect().x);
  const start = await x();
  await expect.poll(x, { intervals: [100] }).toBeLessThan(start - 30);
  await page.getByRole("button", { name: "一時停止" }).click();
  const paused = await x();
  await page.getByLabel("再生速度").selectOption("3.5");
  expect(await x()).toBe(paused);
  await page.getByRole("button", { name: /連続再生/ }).click();
  await expect(envelopes).toHaveCount(3);
  await expect(board.locator(".Notification")).toContainText("3 件");
  await expect(board.locator(".Notification")).toContainText("4 件");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "拡大" })).toBeVisible();
});
