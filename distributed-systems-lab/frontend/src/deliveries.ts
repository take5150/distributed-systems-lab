export const id = "ORD-1042";
export const sku = "BOOK-01";
const saga = "orchestration";
export const item = { sku, quantity: 1 };
export const pdf = `invoices/${id}.pdf`;
export const csv = `invoices/${id}.csv`;
export const bucket = "dsl-invoices";

export function fileNotification(key: string) {
  return { Records: [{ eventSource: "aws:s3", eventName: "ObjectCreated:Put",
    s3: { bucket: { name: bucket }, object: { key, versionId: "example-v1" } } }] };
}

export const consumers = {
  billing: ["Billing", "請求開始を Order に確認"],
  "order-view": ["Order", "一覧への投影・演習では手動"],
  notification: ["Notification", "通知履歴を保存"],
  "order-results": ["Order", "請求結果・補償を反映"],
  "inventory-saga": ["Inventory", "引当の確定・解除を判断"],
  "file-events": ["File", "ファイル履歴を保存"],
};
export type Queue = keyof typeof consumers;
export type Delivery = {
  source: string;
  kind: string;
  caption: string;
  queues: Queue[];
  data: object;
  aggregate?: string;
};

function order(status: string, version: number, caption: string): Delivery {
  const queues: Queue[] = ["order-view", "notification"];
  if (status === "accepted") queues.unshift("billing");
  return {
    source: "Order",
    kind: status === "accepted" ? "order.created" : "order." + status,
    caption, queues,
    data: { id, ...item, status, version, saga: status === "compensating" ? "choreography" : saga },
  };
}

const results: Queue[] = ["order-results", "inventory-saga", "notification"];
// 標準構成の購読条件は infrastructure/localstack/bootstrap.py に対応する。
export const examples: Delivery[] = [
  order("accepted", 1, "注文受付"),
  { source: "Inventory", kind: "inventory.reserved", caption: "在庫引当", queues: ["notification"], data: item },
  order("billing", 2, "請求開始"),
  { source: "Billing", kind: "billing.completed", caption: "請求成功", queues: results,
    data: { saga, pdf, csv } },
  order("completed", 3, "注文完了"),
  { source: "Billing / File", kind: "s3:ObjectCreated:Put", caption: "ファイル作成", queues: ["file-events"],
    data: fileNotification(pdf) },
  { source: "Billing", kind: "billing.failed", caption: "請求失敗", queues: results, data: { saga, pdf: "", csv: "" } },
  { source: "Inventory", kind: "inventory.released", caption: "引当解除", queues: ["order-results", "notification"], data: item },
  order("compensating", 3, "補償中"),
  order("compensated", 3, "補償完了"),
  order("cancelling", 2, "取消中"),
  order("cancelled", 3, "取消完了"),
  order("rejected", 1, "注文拒否"),
  { source: "Inventory", kind: "inventory.changed", caption: "商品登録・更新", queues: [], data: { stock: 12 }, aggregate: sku },
  { source: "Inventory", kind: "inventory.deleted", caption: "商品削除", queues: [], data: {}, aggregate: sku },
];

export const successPath = [
  "inventory.reserved", "order.created", "order.billing",
  "s3:ObjectCreated:Put", "billing.completed", "order.completed",
];

export function sample(event: Delivery, index: number) {
  if (event.kind.startsWith("s3:")) return event.data;
  return {
    schema_version: 1,
    event_id: eventId(index),
    event_type: event.kind,
    aggregate_id: event.aggregate ?? id,
    occurred_at: "2026-12-24T01:00:00+00:00",
    correlation_id: "demo-1042",
    headers: { "x-correlation-id": "demo-1042" },
    data: event.data,
  };
}

export function eventId(index: number) {
  return "00000000-0000-4000-8000-" + String(index + 1).padStart(12, "0");
}
