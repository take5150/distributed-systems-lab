import { id, sku } from "./deliveries";
import { operation, rpc, type Step } from "./scenarioSteps";

const gateway = "API Gateway";
const browser = "ブラウザ";

function request(name: string, title: string, query: string, fn: string, action: string, note: string): Step {
  return {
    name, title, topic: "GraphQL", note, route: [browser, "GraphQL", gateway],
    message: { query }, summary: query, changes: [],
    operations: [operation(browser, "POST /graphql", "必要なフィールドを指定"), operation(gateway, fn, action)],
  };
}

export function graphResponse(field: string, value: object, note: string): Step {
  const data = { [field]: value };
  return {
    name: "data." + field, title: "選択した項目を返す", topic: "GraphQL", note,
    route: [gateway, "GraphQL", browser], message: { data }, changes: [],
    summary: Array.isArray(value) ? "data.orders · 商品情報を含む " + value.length + " 件" : JSON.stringify(value),
    operations: [
      operation(gateway, "Strawberry", "解決した値を data にまとめる"),
      operation(browser, "data." + field, "指定した項目だけを受け取る"),
    ],
  };
}

export function registerOrder() {
  return request("registerOrder", "注文を登録",
    `mutation { registerOrder(id: "${id}", sku: "${sku}", quantity: 1) { id status } }`,
    "Mutation.register_order()", "OrderInput を作り create_order() を呼ぶ",
    "registerOrder は REST と同じ注文登録処理を使います。方式は既定の orchestration と Outbox です。");
}

export function fetchOrder() {
  return [
    request("order", "注文を再照会", `query { order(id: "${id}") { id status version } }`,
      "Query.order()", "注文 ID を gRPC の Key に変換", "請求完了後、同じ注文 ID で Query.order を実行します。"),
    rpc("Get", "原本を読む", "GraphQL", "Order.Get は注文の原本を参照します。",
      operation(gateway, "Query.order()", "invoke で注文を 1 件取得"),
      operation("Order", "Orders.Get()", "lookup() で orders を検索"),
      { id }, "Key · id = " + id, "completed · v3"),
    graphResponse("order", { id, status: "completed", version: 3 }, "登録時の accepted から completed に進んだことを確認できます。"),
  ];
}

// 同じ注文一覧を、リクエスト単位の DataLoader と個別 RPC でそれぞれ読む。
export const queryOrders = [
  { id, sku }, { id: "ORD-1041", sku: "PEN-02" }, { id: "ORD-1040", sku },
];
export const products = [
  { sku, name: "ノート", stock: 11 }, { sku: "PEN-02", name: "ペン", stock: 8 },
];

export function queryScenario(batched: boolean): Step[] {
  const keys = queryOrders.map(row => row.sku);
  const batches = batched ? [Array.from(new Set(keys))] : keys.map(key => [key]);
  return [
    request("orders", "一覧と商品を要求",
      `query { orders { id product(batched: ${batched}) { name stock } } }`,
      "context() → Query.orders()", "リクエスト専用の DataLoader を用意",
      "入れ子の product を指定したので、注文ごとに Order.product が呼ばれます。"),
    rpc("List", "注文を3件取得", "GraphQL", "Query.orders は原本の orders を読みます。CQRS の order_view は経由しません。",
      operation(gateway, "Query.orders()", "invoke で注文一覧を取得"),
      operation("Order", "Orders.List()", "作成日の新しい順に原本を返す"),
      {}, "Empty · 引数なし", "Orders · 3 件 / SKU は 2 種類"),
    ...batches.map((ids, i) => rpc("Batch", batched ? "商品を一括取得" : "商品を個別取得 " + (i + 1),
      "GraphQL", batched
        ? "Order.product が loader.load(sku) を呼び、重複を除いた 2 SKU をまとめて 1 回で取得します。"
        : queryOrders[i].id + " の product を解決。batched: false では同じ SKU でも注文ごとに RPC を送ります。",
      operation(gateway, batched ? "Order.product() → load(keys)" : "Order.product() → invoke()",
        batched ? "context 内の load で SKU を一括照会" : "この注文の SKU だけを照会"),
      operation("Inventory", "Inventory.Batch()", "指定された SKU を products から検索"),
      { ids }, "Keys · ids = " + JSON.stringify(ids), "Products · " + ids.length + " 件")),
    graphResponse("orders", queryOrders.map(({ id, sku }) => {
      const { name, stock } = products.find(p => p.sku === sku)!;
      return { id, product: { name, stock } };
    }), batched ? "SKU ごとに商品を引き直し、3 件の注文順に返します。RPC は一覧 1 回と商品 1 回です。"
      : "3 件とも同じ形式で返します。RPC は一覧 1 回と商品 3 回、合計 4 回です。"),
  ];
}
