import { type Queue, eventId, examples, id, item, pdf, csv, fileNotification, sample, sku } from "./deliveries";
import { fetchOrder, graphResponse, queryScenario, registerOrder } from "./graphScenarios";
import { operation, receiver, rpc, type Change, type Row, type Saga, type Step } from "./scenarioSteps";

import { comparisons, comparisonSteps, type Comparison } from "./comparisonScenarios";

export const scenarios = {
  success: "正常系 · 請求完了まで",
  failed: "請求失敗と引当解除",
  rejected: "在庫不足",
  cancel: "請求開始前のキャンセル",
  lateCancel: "請求開始後のキャンセル拒否",
  cqrs: "CQRS · 読取の遅れと逆順反映",
  mutation: "GraphQL · 注文登録と再照会",
  graphql: "GraphQL · 商品を一括取得",
  nplus: "GraphQL · N+1 の再現",
  deadline: "引当の期限超過と復旧",
  outbox: "Outbox · 発行失敗と再送",
  retry: "S3 保存失敗と請求の再試行",
  duplicate: "重複配送と二重請求の防止",
  ...comparisons,
};
export type Scenario = keyof typeof scenarios;

function eventFor(kind: string) {
  const index = examples.findIndex(e => e.kind === kind);
  if (index < 0) throw new Error(kind);
  return { index, event: examples[index], eid: eventId(index) };
}

function subscriber(queue: Queue, kind: string, direct: boolean, manual: boolean) {
  switch (queue) {
    case "billing": return receiver(queue, "bill()", "重複を調べ、請求開始を Order に確認");
    case "order-view": return manual
      ? receiver(queue, "project()", "projection_inbox に保存し、手動反映を待つ")
      : receiver(queue, "project() → apply_projection()", "新しい版だけを order_view に反映");
    case "notification": return receiver(queue, "notify()", "event_id ごとに通知履歴を 1 件保存");
    case "order-results": return receiver(queue, "on_result()",
      kind === "billing.completed" ? "注文を completed に進める"
        : kind === "inventory.released" ? (direct ? "同期解除済みのため更新しない" : "解除通知で補償を確定")
        : direct ? "Inventory に Release を指示" : "補償中に進み、解除通知を待つ");
    case "inventory-saga": return receiver(queue, "settle()",
      kind === "billing.completed" ? "引当を消費済みに変更"
        : direct ? "自動解除せず Order の指示を待つ" : "自ら Release を実行して在庫を戻す");
    case "file-events": return receiver(queue, "record_events()", "キー・版・イベント名を履歴に保存");
  }
}

// 各ステップはその時点の行を保持する。前後に移動しても再度加算しない。
export function buildScenario(scenario: Scenario, saga: Saga): Step[] {
  if (Object.hasOwn(comparisons, scenario)) return comparisonSteps(scenario as Comparison);
  if (scenario === "graphql" || scenario === "nplus") return queryScenario(scenario === "graphql");
  const mutation = scenario === "mutation";
  if (mutation) saga = "orchestration";
  const manual = scenario === "cqrs";
  const cancel = scenario === "cancel";
  const direct = cancel || saga === "orchestration";
  const steps: Step[] = [];
  const rows = new Map<string, Row>();
  const stock = scenario === "rejected" ? 0 : 12;
  rows.set("catalog.products:" + sku, { sku, stock });
  function write(table: string, pk: string, values: Row): Change {
    const key = table + ":" + values[pk];
    const before = rows.get(key);
    const after = { ...before, ...values };
    rows.set(key, after);
    return { table, pk, before, after };
  }
  const counters = new Map<string, number>();
  function next(table: string) {
    const value = (counters.get(table) ?? 0) + 1;
    counters.set(table, value);
    return value;
  }
  const created = eventFor("order.created");
  const order = { id, ...item, saga };
  const snapshots = new Map<string, Row>();

  function emit(kind: string, note: string, topic: Step["topic"], changes: Change[] = []) {
    const { index, event, eid } = eventFor(kind);
    const source = event.source;
    const data = { ...event.data } as Row;
    if ("saga" in data) data.saga = saga;
    if (kind === "order.compensated" && !direct) data.version = 4;
    const message = sample({ ...event, data }, index);
    const database = source === "Inventory" ? "catalog" : source === "Order" ? "orders" : "billing";
    if (source === "Order") changes.push(write("orders.orders", "id", data));
    const retry = kind === "order.created" && scenario === "outbox";
    const seq = next(database);
    changes.push(write(database + ".outbox", "seq", {
      seq, id: eid, "body.event_type": kind, ...(retry && { attempt: 0, sent_at: "NULL" }),
    }));
    const summary = source === "Order" ? `${id} · status=${data.status} · v${data.version}`
      : source === "Inventory" ? `${id} · sku=${sku} · quantity=1`
      : `${id} · saga=${saga} · ${data.pdf ? "PDF + CSV" : "書類なし"}`;
    // 同期 RPC で確定した行は、Relay が送信する前から図に反映する。
    // 配送時にも JSON と照合できるよう、発行元の変更は参照だけを保持する。
    let origin: Step["origin"];
    const previous = steps.at(-1);
    if (previous?.route[1] === "gRPC" && previous.route[2] === source) {
      previous.changes.push(...changes);
      origin = { rpc: previous.name, changes: previous.changes };
      changes = [];
    }
    // 受付の確定と非同期配送の間に、応答や Relay の失敗を観察する場合。
    if (kind === "order.created" && mutation) {
      const response = graphResponse("registerOrder", { id, status: data.status },
        "引当と注文受付を確定した時点で応答します。請求処理はキュー経由で続きます。");
      response.changes = changes;
      steps.push(response);
      changes = [];
    }
    if (retry) {
      changes.push(write("orders.outbox", "seq", { seq, attempt: 1, next_try: "2026-12-24T01:00:01Z" }));
      steps.push({
        name: "publish", title: "発行失敗", topic: "Outbox", route: ["Order", "内部処理"],
        note: "注文と送信予定は確定済み。送信前に障害が起き、請求・投影・通知にはまだ届きません。",
        changes, message, summary, eventId: eid,
        operations: [operation("Order", "relay() → publish()", "送信失敗。attempt を増やして 1 秒後に再試行")],
      });
      changes = [write("orders.outbox", "seq", { seq, sent_at: "2026-12-24T01:00:01Z" })];
    }
    if (event.queues.includes("order-view")) {
      snapshots.set(eid, data);
      changes.push(manual ? write("orders.projection_inbox", "event_id", {
        event_id: eid, order_id: id, "data.version": data.version, "data.status": data.status,
      }) : write("orders.order_view", "id", data));
    }
    if (event.queues.includes("notification")) {
      changes.push(write("notifications.notices", "sequence", {
        sequence: next("notifications"), order_id: id, event_type: kind, event_id: eid,
      }));
    }
    const sender = source === "Order" ? "transition()" : source === "Billing" ? "bill()"
      : kind === "inventory.released" ? "Inventory.Release()" : "Inventory.Reserve()";
    steps.push({
      name: kind, title: retry ? "同じ ID で再送" : event.caption, topic, note,
      changes, origin, eventId: eid, inputId: source === "Billing" ? created.eid : undefined,
      route: [source, "SNS"], message, summary,
      operations: [
        operation(source, retry || origin || (mutation && kind === "order.created") ? "relay()" : sender + " → relay()",
          retry ? "未送信行を再送し sent_at を記録" : "Outbox のイベントを SNS に発行"),
        ...event.queues.map(q => subscriber(q, kind, direct, manual)),
      ],
      focus: topic === "CQRS" ? "order-view" : kind === "billing.failed" && !direct ? "Inventory"
        : kind === "inventory.released" && direct ? "Inventory" : undefined,
    });
  }

  const key = "Key · id = " + id;
  const reservation = { order_id: id, ...item };
  if (mutation) steps.push(registerOrder());
  const input = { ...order, delivery: "outbox", manual_projection: manual };
  steps.push(rpc("Create", "注文を保存", manual ? "CQRS" : mutation ? "GraphQL" : "注文",
    "まず注文を reserving で保存します。Create の応答は次の在庫引当の結果で決まります。",
    operation("API Gateway", "create_order()", "OrderInput を NewOrder に変換"),
    operation("Order", "Orders.Create()", "注文 ID ごとに 1 行保存し、引当へ進む"),
    input, `NewOrder · ${id} · ${sku} × 1`,
    scenario === "deadline" ? "DEADLINE_EXCEEDED" : stock ? "引当後に accepted" : "引当後に FAILED_PRECONDITION",
    [write("orders.orders", "id", { ...input, status: "reserving", version: 0 })]));
  if (scenario === "deadline") {
    steps.push(rpc("Reserve", "引当の期限超過", "再試行",
      "3 秒の遅延に対し、締切は 1.2 秒。注文は reserving のまま残り、在庫は変わりません。",
      operation("Order", "Breaker.reserve()", "締切付きで引当を要求"),
      operation("Inventory", "Inventory.Reserve()", "遅延後に期限切れを検出し処理を中止"),
      reservation, `Reservation · ${id} · ${sku} × 1`, "DEADLINE_EXCEEDED"));
  }
  const recovered = scenario === "deadline";
  steps.push(rpc("Reserve", recovered ? "引当を再開" : "在庫を確認", recovered ? "再試行" : "注文",
    recovered ? "障害解消後、recover が作成から 3 秒を超えた注文を見つけ、同じ注文 ID で引当を再開します。"
      : stock ? "在庫を 1 点減らし、注文 ID で引当を記録します。" : "在庫が 0 なので引当を拒否します。予約行は作りません。",
    operation("Order", recovered ? "recover() → reserve_pending()" : "reserve_pending()", "注文行をロックして引当を依頼"),
    operation("Inventory", "Inventory.Reserve()", stock ? "引当・在庫・Outbox を一緒に確定" : "在庫数と注文数を比較し、引当を拒否"),
    reservation, `Reservation · ${id} · ${sku} × 1`, stock ? "Product · stock = 11" : "FAILED_PRECONDITION",
    stock ? [
      write("catalog.products", "sku", { sku, stock: stock - 1 }),
      write("catalog.reservations", "order_id", { ...reservation, released: false, consumed: false }),
    ] : []));
  if (!stock) {
    emit("order.rejected", "Order は拒否を記録します。請求も補償も発生しません。", "CQRS");
    return steps;
  }
  emit("inventory.reserved", "Inventory が引当と同時に保存したイベントから、最初の通知を作ります。", "Outbox");
  emit("order.created", scenario === "outbox" ? "復旧後に同じ event_id を再送。請求と一覧への反映が始まります。"
    : manual ? "受付は v1。演習注文では投影用の受信記録だけを保存し、一覧は手動で更新します。"
    : "1 件の受付から、請求開始・一覧への投影・通知保存がそれぞれのキューで進みます。",
    scenario === "outbox" ? "Outbox" : "CQRS");

  function cancelRequest(allowed: boolean) {
    steps.push(rpc("Cancel", allowed ? "取消を要求" : "取消を拒否", "Saga",
      allowed ? "Cancel が ClaimBilling より先に注文行をロックした例です。"
        : "ClaimBilling が先に確定したので取消を拒否します。在庫を戻さず請求を続けます。",
      operation("API Gateway", "cancel()", "対象の注文 ID を指定"),
      operation("Order", "Orders.Cancel()", allowed ? "accepted から取消処理へ" : "billing のため状態変更を拒否"),
      { id }, key, allowed ? "解除後に cancelled" : "FAILED_PRECONDITION"));
  }
  function claim(again = false) {
    steps.push(rpc("ClaimBilling", again ? "請求状態を再確認" : "請求開始を要求", again ? "再試行" : "請求",
      again ? "同じ注文はすでに billing。版を増やさず同じ状態を返します。"
        : "Billing が書類を作る前に、Order が注文をロックして取消と請求のどちらを進めるか決めます。",
      operation("Billing", "bill()", "請求の重複がないことを確認"),
      operation("Order", "Orders.ClaimBilling()", again ? "現状を返す。イベントの再発行なし" : "accepted なら billing へ進める"),
      { id }, key, "Order · billing · v2"));
  }
  function redeliver(duplicate: boolean) {
    const original = steps.find(s => s.name === "order.created")!;
    steps.push({
      name: "order.created", title: duplicate ? "重複を検出" : "請求を再試行", topic: duplicate ? "冪等性" : "再試行",
      note: duplicate ? "処理済みの注文 ID またはイベント ID を検出。請求・書類・結果イベントは増えません。"
        : "一時障害を解消。削除しなかったメッセージが同じ event_id で再び届きます。",
      route: ["SQS", "SQS"], message: original.message, summary: original.summary, eventId: created.eid, changes: [],
      operations: [receiver("billing", "bill()", duplicate ? "invoices に同じ ID があり、処理を終了" : "請求が未確定なので再開")],
    });
  }
  if (cancel) {
    cancelRequest(true);
    emit("order.cancelling", "取消の意思を保存し、後から届く請求開始を防ぎます。", "Saga");
  } else {
    claim();
    emit("order.billing", "注文が billing に進みます。ここからは取消できません。", "請求");
    if (scenario === "lateCancel") cancelRequest(false);
    if (scenario === "retry") {
      steps.push({
        name: "s3_failure", title: "書類を保存できない", topic: "再試行", route: ["Billing", "内部処理"],
        note: "S3 への保存直前で一時的に失敗。請求はロールバックし、業務上の失敗を表す billing.failed は発行しません。",
        message: { key: pdf, content_type: "application/pdf" }, summary: "保存予定 · " + pdf, changes: [],
        operations: [operation("Billing", "bill() → consume()", "メッセージを削除せず、再受信まで 1 秒待つ")],
      });
      redeliver(false);
      claim(true);
    }
    const success = scenario !== "failed";
    if (success) {
      for (const path of [pdf, csv]) {
        const ext = path === pdf ? "PDF" : "CSV";
        const message = fileNotification(path);
        const { eventName, s3 } = message.Records[0];
        const version = s3.object.versionId;
        steps.push({
          name: path === pdf ? "s3:ObjectCreated:Put" : "ObjectCreated:Put", title: ext + " を保存", topic: "請求",
          note: ext + " を S3 に保存。オブジェクトごとに S3 から file-events へ直接通知し、File が履歴を残します。",
          route: ["Billing", "S3"], message, summary: path + " · " + version,
          operations: [operation("Billing", "documents() → put_once()", ext + " を生成し、未保存のキーだけ書き込む"),
            subscriber("file-events", "", direct, manual)],
          changes: [write("files.file_events", "identity", {
            identity: path + "|" + version + "|" + eventName + "|", key: path, version, event: eventName,
          })],
        });
      }
    }
    const invoice = write("billing.invoices", "order_id", {
      order_id: id, event_id: created.eid, status: success ? "completed" : "failed",
      pdf: success ? pdf : "", csv: success ? csv : "",
    });
    if (success) {
      emit("billing.completed", "請求と結果イベントが一緒に確定。Inventory は引当を消費済みにし、Order は完了処理へ進みます。", "請求", [
        invoice, write("catalog.reservations", "order_id", { order_id: id, consumed: true }),
      ]);
      emit("order.completed", manual ? "原本は completed · v3。3 件のイベントを受信しましたが、一覧はまだ未反映です。"
        : "注文完了。原本と一覧が completed · v3 で揃い、請求は 1 件、PDF と CSV は各 1 件です。", "CQRS");
      if (scenario === "duplicate") redeliver(true);
      if (mutation) steps.push(...fetchOrder());
      if (manual) {
        // ApplyEvent は新しい版だけを反映する。v1 → v3 → v1 で逆順と重複を同時に確認する。
        for (const eid of [created.eid, eventFor("order.completed").eid, created.eid]) {
          const data = snapshots.get(eid)!;
          const current = rows.get("orders.order_view:" + id);
          const apply = !current || current.version < data.version;
          const value = apply ? data : current;
          steps.push(rpc("ApplyEvent", apply ? "v" + data.version + " を反映" : "古い版を無視", "CQRS",
            !apply ? "v3 に対して v1 が再到着。version の条件で更新を見送り、一覧は completed のままです。"
              : !current ? "原本は v3 のまま、受信記録の v1 だけを一覧に反映します。"
              : "イベントには注文全体が入るので、v2 を飛ばして v3 まで追いつけます。",
            operation("API Gateway", "apply_event()", "注文 ID と受信済みイベント ID を指定"),
            operation("Order", "Orders.ApplyEvent() → apply_projection()", apply ? "order_view を v" + data.version + " に更新" : "v3 < v1 は偽。更新は 0 件"),
            { order_id: id, event_id: eid }, "ProjectionStep · " + id + " · v" + data.version,
            "Order · " + value.status + " · v" + value.version,
            apply ? [write("orders.order_view", "id", data)] : []));
        }
        steps.push(rpc("Projection", "一覧を読む", "CQRS", "GET /api/orders?projected=true は一覧用の order_view を読みます。",
          operation("API Gateway", "orders(projected=True)", "読取モデルの一覧を要求"),
          operation("Order", "Orders.Projection()", "order_view を注文 ID 順で返す"),
          {}, "Empty · 引数なし", "Orders · completed · v3"));
      }
      return steps;
    }
    emit("billing.failed", direct ? "請求失敗が確定。Order が補償を指示し、Inventory は指示を待ちます。"
      : "請求失敗が確定。Inventory はイベントを受けて自ら解除し、Order は解除通知を待ちます。", "Saga", [invoice]);
    if (!direct) emit("order.compensating", "Order が先に失敗を受信した例です。解除通知が先に届くと、この段階を省略できます。", "Saga");
  }
  if (direct) steps.push(rpc("Release", "引当解除を依頼", "Saga", "Order が解除を指示し、同期応答を待ちます。再度呼んでも在庫は一度だけ戻ります。",
    operation("Order", cancel ? "finish_cancel()" : "on_result()", "注文 ID で解除を依頼"),
    operation("Inventory", "Inventory.Release()", "未解除かつ未消費の引当だけを戻す"),
    { id }, key, "Empty · 解除成功"));
  emit("inventory.released", direct ? "在庫を 1 点復元。Order は解除イベントを待たず、Release の応答で先へ進みます。"
    : "Inventory が自ら在庫を復元し、解除通知を発行。Order が order-results で受け取ります。", "Saga", [
    write("catalog.products", "sku", { sku, stock }),
    write("catalog.reservations", "order_id", { order_id: id, released: true }),
  ]);
  if (cancel) emit("order.cancelled", "引当解除に成功したので取消を確定します。請求は作りません。", "Saga");
  else emit("order.compensated", direct ? "Order が同期応答で補償を確定。注文と一覧は compensated · v3 です。"
    : "Order が inventory.released で補償を確定。補償中を経たので v4 です。", "Saga");
  return steps;
}
