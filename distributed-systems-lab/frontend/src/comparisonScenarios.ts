import { operation, type Change, type Row, type Step } from "./scenarioSteps";

export const comparisons = {
  lostReply: "比較① 応答消失と再試行",
  scale: "比較② Consumer の水平分散",
  reverse: "比較③ イベントの順序逆転",
  cascade: "比較④ 障害の連鎖と復旧",
  contract: "比較⑤ イベント契約の変更",
};
export type Comparison = keyof typeof comparisons;

type RecordLine = [string, string, string];
type Scene = {
  title: string; name: string; note: string; summary: string;
  message: object; changes?: Change[]; reply?: string;
  via: "gRPC" | "HTTP" | "SQS" | "内部処理";
  source: [string, string, string];
  targets: [string, string, string][];
  // 同じキーの行は置き換え、直前までの比較結果を残す。
  result: RecordLine;
};

export function comparisonSteps(key: Comparison): Step[] {
  const steps: Step[] = [];
  const results = new Map<string, RecordLine>();
  function add(s: Scene) {
    const operations = [s.source, ...s.targets].map(args => operation(...args));
    results.set(s.result[0], s.result);
    steps.push({
      name: s.name, title: s.title, note: s.note, summary: s.summary,
      message: s.message, changes: s.changes ?? [], reply: s.reply,
      topic: "比較", operations,
      route: s.via === "gRPC" || s.via === "HTTP"
        ? [s.source[0], s.via, s.targets[0][0]] : [s.source[0], s.via],
      comparison: { results: [...results.values()], current: s.result[0] },
    });
  }
  const rows = new Map<string, Row>();
  function write(table: string, pk: string, data: Row): Change {
    const id = table + data[pk];
    const before = rows.get(id);
    const after = { ...before, ...data };
    rows.set(id, after);
    return { table, pk, before, after };
  }
  if (key === "lostReply") {
    for (const same of [true, false]) {
      const label = same ? "同じ ID" : "新しい ID";
      const sku = same ? "TRIAL-A" : "TRIAL-B";
      const id = same ? "trial-a1" : "trial-b1";
      const next = same ? id : "trial-b2";
      rows.set("catalog.products" + sku, { sku, stock: 10 });
      const accept = (order: string, stock: number) => [
        write("catalog.products", "sku", { sku, stock }),
        write("catalog.reservations", "order_id", { order_id: order, sku, quantity: 1 }),
        write("orders.orders", "id", { id: order, sku, status: "accepted", version: 1 }),
      ];
      add({
        title: label + " · 初回", name: "Create", via: "gRPC",
        source: ["API Gateway", "trial_order()", "数量 1 で注文"],
        targets: [["Order", "Create()", "引当と受付が成功"]],
        message: { id, sku, quantity: 1 }, summary: id + " · 在庫 10 → 9", reply: "accepted",
        note: "在庫10点の専用商品で開始。引当も注文も確定しています。次に Gateway が成功応答を破棄します。",
        changes: accept(id, 9), result: [label, id, "注文 1 · 在庫 9"],
      });
      add({
        title: "成功応答を破棄", name: "504", via: "HTTP",
        source: ["API Gateway", "trial_order()", "成功応答を破棄"],
        targets: [["ブラウザ", "fetch()", "HTTP 504"]],
        message: { detail: "演習で注文の応答を破棄" }, summary: "HTTP 504 · X-Lab-Loss: 1",
        note: "ブラウザにはタイムアウトだけが届きます。受付済みの注文は取り消されません。",
        result: [label, "HTTP 504", "注文 1 · 在庫 9"],
      });
      add({
        title: label + " で再試行", name: "Create", via: "gRPC",
        source: ["API Gateway", "trial_order()", next],
        targets: [["Order", "Create()", same ? "既存の注文を返す" : "別の注文を登録"]],
        message: { id: next, sku, quantity: 1 }, summary: id + " → " + next, reply: "accepted",
        note: same ? "同じ ID と内容なので、在庫の再引当もイベントの追加もありません。"
          : "商品と数量は同じでも、別の ID は新規注文です。さらに1点引き当てます。",
        changes: same ? [] : accept(next, 8),
        result: [label, next, same ? "注文 1 · 在庫 9" : "注文 2 · 在庫 8"],
      });
      for (const [i, order] of (same ? [id] : [id, next]).entries()) {
        const event_id = "created-" + order;
        add({
          title: order + " の請求", name: "order.created", via: "SQS",
          source: ["billing", "ReceiveMessage", "SQS · " + order],
          targets: [["Billing", "bill()", "請求を1件確定"]],
          message: { event_id, event_type: "order.created", aggregate_id: order },
          summary: "注文 " + order + " · 請求 " + (i + 1) + " 件目",
          note: "請求開始の確認と書類作成を経て、注文ごとに請求が確定します。ここでは再試行後に受信する例を示します。",
          changes: [write("billing.invoices", "order_id", { order_id: order, event_id, status: "completed" })],
          result: [label, same ? "注文 1 · 在庫 9" : "注文 2 · 在庫 8", "請求 " + (i + 1) + " 件"],
        });
      }
    }
  } else if (key === "scale") {
    for (const count of [1, 3]) {
      for (let done = count; done <= 9; done += count) {
        const ids = Array.from({ length: count }, (_, i) => "sample-" + (done - count + i));
        add({
          title: count + " 並列 · " + done + "/9", name: "ReceiveMessage", via: "SQS",
          source: ["一時 SQS", "ReceiveMessage", "受信前の残り " + (9 - done + count) + " 件"],
          targets: ids.map((id, i) => ["Worker " + (i + 1), "receive()", id + " · 250 ms"]),
          message: ids.map(aggregate_id => ({ aggregate_id, event_type: "order.created", data: { quantity: 1 } })),
          summary: "1 件ずつ競合受信 · " + count + " プロセス",
          note: count === 1 ? "9件を順番に処理します。処理後にキューから削除。時間は通信などを除いた理論値です。"
            : "別の9件を3プロセスで分担します。同じメッセージの複製ではありません。均等に処理できた場合の例です。",
          result: [count + " 並列", done + " / 9 件", (done / count * 250) + " ms（理論値）"],
        });
      }
    }
  } else if (key === "contract") {
    for (const [i, data] of [{ quantity: 1 }, { quantity: 1, unit: "個" }, { units: 1 }].entries()) {
      const version = i === 2 ? 2 : 1;
      const event_id = "sample-event-" + i;
      const label = ["v1 基本", "v1 項目追加", "v2 名前変更"][i];
      add({
        title: label, name: "order.created", via: "SQS",
        source: ["一時 SQS × 2", "send_message_batch()", "同じ event_id"],
        targets: [["旧 Consumer", "decode()", version === 2 ? "未対応の版" : "受理 · 1 個"],
          ["新 Consumer", "decode()", "受理 · 1 個"]],
        message: { event_id, event_type: "order.created", schema_version: version, data },
        summary: event_id + " · " + JSON.stringify(data),
        note: ["同じイベントを別々のキューに配信。新旧どちらも v1 の quantity を読めます。",
          "任意項目 unit を追加しても、旧 Consumer は必要な quantity を使い続けられます。",
          "v2 は units に変更。旧 Consumer は版を拒否します。両方の版を読める Consumer を先に配備する理由です。"][i],
        result: [label, version === 2 ? "旧 · 拒否" : "旧 · 受理", "新 · 受理"],
      });
    }
  } else if (key === "reverse") {
    const id = "trial-view";
    for (const version of [3, 2, 1]) {
      const event_id = "view-event-" + version;
      const status = ["", "accepted", "billing", "completed"][version];
      const label = "到着 v" + version;
      add({
        title: "v" + version + " を再配送", name: "ReceiveMessage", via: "SQS",
        source: ["一時 SQS", "send_message()", event_id],
        targets: [["API Gateway", "reverse()", "参照を受信"]],
        message: { Body: event_id }, summary: "projection_inbox · " + event_id,
        note: "原本は完了済み。受信記録3件の ID だけを逆順に再配送します。次の ID は今回の反映が終わってから送ります。",
        result: [label, status, "反映待ち"],
      });
      add({
        title: version === 3 ? "v3 を反映" : "v" + version + " を無視", name: "ApplyEvent", via: "gRPC",
        source: ["API Gateway", "reverse()", "v" + version + " を指定"],
        targets: [["Order", "apply_projection()", version === 3 ? "一覧に v3 を保存" : "更新 0 件"]],
        message: { order_id: id, event_id }, summary: "原本 v3 · 受信 " + status, reply: "completed · v3",
        changes: version === 3 ? [write("orders.order_view", "id", { id, status, version })] : [],
        note: version === 3 ? "イベントは注文全体のスナップショットです。最初の v3 だけで完了状態を作れます。"
          : "無条件に上書きすると " + status + " に戻ります。現在の v3 より古いため一覧は変わりません。",
        result: [label, status, "一覧 v3"],
      });
    }
  } else {
    const sku = "TRIAL-SLOW";
    let stock = 10;
    rows.set("catalog.products" + sku, { sku, stock });
    function reserve(index: number, delay: number, recovery: boolean) {
      const id = "trial-" + (index + 1);
      const blocked = index === 5 && !recovery;
      const timeout = delay > 1200;
      const result = blocked ? "503" : timeout ? "504" : "201";
      const changes = recovery ? [] : [write("orders.orders", "id", { id, sku, status: "reserving", version: 0 })];
      if (!blocked && !timeout) {
        changes.push(write("catalog.products", "sku", { sku, stock: --stock }),
          write("orders.orders", "id", { id, status: "accepted", version: 1 }));
      }
      const state = blocked ? "Open · 遮断" : timeout ? (index === 4 ? "Open · 5秒" : "連続失敗 " + (index - 1)) : "Closed";
      add({
        title: recovery ? id + " を復旧" : id + " · " + delay + " ms",
        name: blocked ? "Open" : "Reserve", via: blocked ? "内部処理" : "gRPC",
        source: ["Order", recovery ? "recover()" : "Breaker.reserve()", blocked ? "RPC を遮断" : "期限 1200 ms"],
        targets: blocked ? [] : [["Inventory", "Reserve()", timeout ? "期限超過" : "引当成功"]],
        message: blocked ? { id, grpc_code: "UNAVAILABLE" } : { order_id: id, sku, quantity: 1, lab_delay_ms: delay },
        summary: recovery ? "自動復旧 · " + id : "HTTP " + result + " · " + state,
        reply: blocked ? undefined : timeout ? "DEADLINE_EXCEEDED" : "stock = " + stock,
        note: blocked ? "遅延をゼロに戻しても遮断中です。Inventory に送信せず、Gateway は直ちに 503 を返します。"
          : recovery ? (index === 2 ? "5秒後に1件だけ試行。成功すると遮断を解除します。初回の遅延は引き継ぎません。"
            : "引当待ちの注文を同じ ID で復旧します。受付後の請求は非同期で進みます。")
          : timeout ? "引当が期限を超え、Order のエラーが Gateway に伝わります。3回連続すると5秒間遮断します。"
          : "注文を保存して引当を実行。1.2秒以内に応答し、Gateway は HTTP 201 を返します。",
        changes, result: [id, recovery ? "自動復旧" : "HTTP " + result, recovery ? "受付済み" : state],
      });
    }
    [0, 600, 1400, 1600, 1800, 0].forEach((ms, i) => reserve(i, ms, false));
    for (let i = 2; i < 6; i++) reserve(i, 0, true);
  }
  return steps;
}
