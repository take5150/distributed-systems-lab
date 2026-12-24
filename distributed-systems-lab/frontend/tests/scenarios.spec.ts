import { expect, test, type Page } from "@playwright/test";
import { buildScenario, type Scenario } from "../src/scenarios";

test("送信障害と再配信でも請求と在庫は一度だけ確定する", () => {
  for (const scenario of ["outbox", "retry", "duplicate", "deadline", "lateCancel"] as const) {
    const steps = buildScenario(scenario, "orchestration");
    const created = steps.find(s => s.name === "order.created")!;
    const invoices = steps.flatMap(s => s.changes).filter(c => c.table === "billing.invoices");
    expect(invoices).toHaveLength(1);
    expect(invoices[0].after).toMatchObject({ status: "completed", event_id: created.eventId });
    expect(steps.filter(s => s.name === "order.billing")).toHaveLength(1);
    expect(steps.filter(s => s.name === "order.completed")).toHaveLength(1);
    expect(steps.some(s => ["Release", "billing.failed"].includes(s.name))).toBeFalsy();
    if (scenario === "outbox") {
      const failed = steps.find(s => s.name === "publish")!;
      expect(failed.route[1]).toBe("内部処理");
      expect(failed.changes.at(-1)?.after.attempt).toBe(1);
      expect(created.eventId).toBe(failed.eventId);
      expect(created.changes[0].before?.attempt).toBe(1);
    } else if (scenario === "retry" || scenario === "duplicate") {
      const again = steps.find(s => s.route[1] === "SQS")!;
      expect(again.message).toEqual(created.message);
      expect(again.operations.map(op => op.queue)).toEqual(["billing"]);
      expect(again.changes).toHaveLength(0);
      expect(steps.filter(s => s.name === "ClaimBilling")).toHaveLength(scenario === "retry" ? 2 : 1);
    } else if (scenario === "deadline") {
      const [first, second] = steps.filter(s => s.name === "Reserve");
      expect(first.reply).toBe("DEADLINE_EXCEEDED");
      expect(first.changes).toHaveLength(0);
      expect(second.message).toEqual(first.message);
      expect(second.changes[0].after.stock).toBe(11);
    } else {
      expect(steps.find(s => s.name === "Cancel")?.reply).toBe("FAILED_PRECONDITION");
    }
  }
});

test("GraphQL の登録は既定の Saga を使い、受付後に原本を再照会する", () => {
  const steps = buildScenario("mutation", "choreography");
  expect(steps[0].operations[1].fn).toBe("Mutation.register_order()");
  expect(steps[1].message).toMatchObject({ saga: "orchestration", delivery: "outbox" });
  expect(steps.find(s => s.name === "data.registerOrder")?.message)
    .toMatchObject({ data: { registerOrder: { status: "accepted" } } });
  expect(steps.slice(-3).map(s => s.name)).toEqual(["order", "Get", "data.order"]);
  expect(steps.at(-1)?.message).toMatchObject({ data: { order: { status: "completed", version: 3 } } });
});

async function openFlow(page: Page, scenario: Scenario) {
  await page.route("**/api/**", route => route.fulfill({ json: [] }));
  await page.goto("/#flow");
  await page.getByLabel("シナリオ").selectOption(scenario);
  return page.locator(".timeline").getByRole("button");
}

test("正常系で S3 から 2 件の履歴を受信し、請求と一覧が揃う", async ({ page }) => {
  const steps = await openFlow(page, "success");
  const map = page.locator(".network");
  await expect(map).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator(".live-changes")).toBeInViewport({ ratio: 0.99 });
  await steps.filter({ hasText: "PDF を保存" }).click();
  await expect(map.locator(".sns")).toHaveAttribute("data-lit", "false");
  await expect(map.locator(".s3")).toHaveAttribute("data-lit", "true");
  await expect(map.locator(".subscriptions button:enabled")).toHaveText([/file-events/]);
  await expect(page.locator(".live-changes")).toContainText("ORD-1042.pdf");
  await steps.filter({ hasText: "CSV を保存" }).click();
  await expect(page.locator(".live-changes")).toContainText("ORD-1042.csv");
  await steps.last().click();
  await expect(map.locator(".File")).toContainText("履歴 2 件");
  await expect(map.locator(".Inventory")).toContainText("消費済み");
  await expect(map.locator(".Billing")).toContainText("completed");
  await expect(map.locator(".Order")).toContainText("原本 v3 · 一覧 v3");
});

test("独立した SQS と受信関数を選択でき、補償の主体が切り替わる", async ({ page }) => {
  const steps = await openFlow(page, "failed");
  const map = page.locator(".network");
  await steps.filter({ hasText: "ClaimBilling" }).click();
  await expect(map.locator(".Order")).toContainText("原本 v2 · 一覧 v1");
  await steps.filter({ hasText: "· Release" }).click();
  await expect(map.locator(".Inventory")).toContainText("11 → 12 点");
  await steps.filter({ hasText: "billing.failed" }).click();
  await expect(map.locator(".service [data-queue]")).toHaveCount(0);
  await expect(map.locator("[data-queue]")).toHaveCount(6);
  await expect(map.locator(".Order")).toHaveAttribute("data-focus", "true");
  await map.getByRole("button", { name: /inventory-saga/ }).click();
  await expect(map.locator(".Inventory")).toHaveAttribute("data-focus", "true");
  await expect(map.locator(".network-key")).toContainText("指示を待つ");
  await page.getByRole("button", { name: "Choreography で比較" }).click();
  await expect(map.locator(".network-key")).toContainText("自ら Release");
  await expect(map.locator(".Inventory")).toHaveAttribute("data-focus", "true");
  await page.locator(".operation-list").getByRole("button", { name: /notify/ }).click();
  await expect(map.locator(".Notification")).toHaveAttribute("data-focus", "true");
});

test("SQS の待機中は原本だけが進み、Worker 受信後に投影が追いつく", async ({ page }) => {
  const steps = await openFlow(page, "success");
  await steps.filter({ hasText: "order.created" }).click();
  await page.getByRole("button", { name: /連続再生/ }).click();
  const seek = (progress: number) => page.locator(".scene-time").evaluate((element, fraction) => {
    const animation = element.getAnimations()[0];
    animation.pause();
    animation.currentTime = Number(animation.effect!.getTiming().duration) * fraction;
  }, progress);
  const map = page.locator(".network");
  await seek(.58);
  await expect(map).toHaveAttribute("data-stage", "queued");
  await expect(map.locator(".subscriptions [data-focus=true]")).toHaveCount(3);
  await expect(map.locator(".Order")).toContainText("原本 v1 · 一覧 未反映");
  await expect(page.locator(".live-changes")).not.toContainText("order_view");
  await seek(.72);
  await expect(map.locator(".consume path[data-flight]")).toHaveCount(3);
  await expect(map.locator(".Notification")).toContainText("1 件");
  await seek(.92);
  await expect(map.locator(".Order")).toContainText("原本 v1 · 一覧 v1");
  await expect(map.locator(".Notification")).toContainText("2 件");
  await expect(map.locator(".network-key")).toContainText("apply_projection()");
});

test("CQRS の手動反映では原本と一覧が別々に進み、古い版を無視する", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  const steps = await openFlow(page, "cqrs");
  const order = page.locator(".network .Order");
  await steps.filter({ hasText: "order.completed" }).click();
  await expect(page.locator(".network")).toBeInViewport({ ratio: .99 });
  await expect(order).toContainText("原本 v3 · 一覧 未反映");
  await expect(page.locator(".live-changes")).toContainText("projection_inbox");
  for (const [title, version] of [["v1 を反映", 1], ["v3 を反映", 3], ["古い版を無視", 3]] as const) {
    await steps.filter({ hasText: title }).click();
    await expect(order).toContainText("原本 v3 · 一覧 v" + version);
  }
  await expect(page.locator(".live-changes")).toContainText("書き込みはありません");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});

test("GraphQL の商品照会で DataLoader と N+1 の戻り値と RPC 数を比較", async ({ page }) => {
  const steps = await openFlow(page, "graphql");
  await steps.filter({ hasText: "Batch" }).click();
  await expect(page.locator(".operation-list")).toContainText("Order.product()");
  await expect(page.locator(".message-summary")).toContainText('["BOOK-01","PEN-02"]');
  await steps.last().click();
  const result = await page.locator("#message-body pre").textContent();
  await expect(page.locator(".rpc-count")).toContainText("RPC 合計 2 回");
  await page.getByRole("button", { name: "N+1 で比較" }).click();
  await expect(page.locator(".rpc-count")).toContainText("RPC 合計 4 回");
  await expect(steps.filter({ hasText: "Batch" })).toHaveCount(3);
  expect(await page.locator("#message-body pre").textContent()).toEqual(result);
  await page.getByRole("button", { name: "DataLoader で比較" }).click();
  await expect(page.locator(".rpc-count")).toContainText("RPC 合計 2 回");
});

test("比較演習の受付・再配送・遮断と復旧を照合する", () => {
  const path = (key: Scenario) => buildScenario(key, "orchestration");
  const lost = path("lostReply");
  expect(lost.filter(s => s.name === "504")).toHaveLength(2);
  expect(lost.filter(s => s.name === "Create").map(s => s.changes.length)).toEqual([3, 0, 3, 3]);
  expect(lost.flatMap(s => s.changes).filter(c => c.table === "billing.invoices")).toHaveLength(3);
  const reverse = path("reverse");
  expect(reverse.filter(s => s.name === "ApplyEvent").map(s => s.changes.length)).toEqual([1, 0, 0]);
  const cascade = path("cascade");
  expect(cascade[5].route).toEqual(["Order", "内部処理"]);
  expect(cascade.slice(2, 5).every(s => s.reply === "DEADLINE_EXCEEDED")).toBe(true);
  expect(cascade.slice(6).map(s => s.message)).toEqual(cascade.slice(2, 6).map((_, i) => ({
    order_id: "trial-" + (i + 3), sku: "TRIAL-SLOW", quantity: 1, lab_delay_ms: 0,
  })));
  expect(cascade.at(-1)?.reply).toBe("stock = 4");
});

for (const width of [375, 1280]) {
  test("比較5件の全ステップと結果を表示 · " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const steps = await openFlow(page, "lostReply");
    const board = page.locator(".trial-map");
    for (const [name, expected] of [
      ["lostReply", ["請求 1 件", "請求 2 件"]],
      ["scale", ["2250 ms", "750 ms"]],
      ["reverse", ["一覧 v3", "一覧 v3", "一覧 v3"]],
      ["cascade", ["201", "201", "受付済み", "受付済み", "受付済み", "受付済み"]],
      ["contract", ["旧 · 受理", "旧 · 受理", "旧 · 拒否"]],
    ] as const) {
      await page.getByLabel("シナリオ").selectOption(name);
      const scenes = buildScenario(name, "orchestration");
      await expect(steps).toHaveCount(scenes.length);
      for (let i = 0; i < scenes.length; i++) {
        await steps.nth(i).click();
        await expect(board.locator("[data-current=true]")).toContainText(scenes[i].comparison!.current);
        expect(await board.evaluate(root => document.documentElement.scrollWidth <= innerWidth &&
          [...root.querySelectorAll("button, .trial-results, .trial-results div")].every(el =>
            el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1))).toBeTruthy();
      }
      await expect(board.locator(".trial-results div")).toContainText([...expected]);
      await page.getByRole("button", { name: "← 前へ" }).click();
      await page.getByRole("button", { name: "次へ →" }).click();
      await expect(board.locator(".trial-results div")).toContainText([...expected]);
    }
  });
}

test("3つの Worker に分岐し、処理後に件数を進める", async ({ page }) => {
  const steps = await openFlow(page, "scale");
  await steps.nth(9).click();
  await page.getByRole("button", { name: /連続再生/ }).click();
  const seek = (fraction: number) => page.locator(".scene-time").evaluate((el, t) => {
    const clock = el.getAnimations()[0];
    clock.pause();
    clock.currentTime = 7000 * t;
  }, fraction);
  await seek(.45);
  await expect(page.locator(".trial-map .envelope:visible")).toHaveCount(3);
  await expect(page.locator(".trial-results div")).toHaveCount(1);
  await seek(.85);
  await expect(page.locator(".trial-results div")).toHaveCount(2);
  await page.locator(".trial-target").last().click();
  await expect(page.locator(".operation-list [aria-pressed=true]")).toContainText("Worker 3");
  await expect(page.getByRole("button", { name: /再開/ })).toBeVisible();
});
