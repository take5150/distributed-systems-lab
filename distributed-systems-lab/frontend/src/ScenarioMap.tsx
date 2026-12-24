import { id, sku, type Queue } from "./deliveries";
import { products, queryOrders } from "./graphScenarios";
import { stageLabels, type useDeliveryMotion, visibleWrites } from "./scenarioMotion";
import type { Scenario } from "./scenarios";
import type { Operation, Step } from "./scenarioSteps";

type Motion = ReturnType<typeof useDeliveryMotion>;

// 各サービスの送信経路はキューの間を通す。下段の 2 キューは各 Worker へ下向きに接続。
const links = [
  ["API Gateway", "Order", "M290 24 H476 Q500 24 500 48 V64"],
  ["API Gateway", "Inventory", "M155 42 V64"],
  ["Order", "Inventory", "M365 124 H290"],
  ["Billing", "Order", "M710 124 H635"],
  ["Inventory", "SNS", "M54 184 V304"],
  ["Order", "SNS", "M380 184 V197 H323 V304"],
  ["Billing", "SNS", "M815 184 V197 H701 V289 H678 V304"],
  ["Billing", "S3", "M960 184 V304"],
  ["ブラウザ", "API Gateway", "M710 24 H290"],
  ["API Gateway", "ブラウザ", "M290 24 H710"],
];

// キュー名、中心の x 座標、幅、SNS/S3 から SQS への線。座標系は 1000 × 600。
const subscriptions: [Queue, number, number, string][] = [
  ["inventory-saga", 195, 216, "M195 304 V268"],
  ["order-view", 423, 166, "M423 304 V268"],
  ["order-results", 603, 166, "M603 304 V268"],
  ["billing", 824, 196, "M644 304 V280 H824 V268"],
  ["notification", 155, 250, "M155 352 V385"],
  ["file-events", 845, 250, "M845 352 V385"],
];

function queryResults(history: Step[], stage: Motion["stage"], batched: boolean, focus: Operation) {
  const arrived = stage === "send" ? history.slice(0, -1) : history;
  const list = arrived.filter(s => s.name === "List").length;
  const batches = arrived.filter(s => s.name === "Batch");
  const count = batches.length;
  return <div className="query-results">
    <div className="rpc-count"><strong>RPC 合計 {list + count} 回</strong>
      <span>Order.List × {list}</span><span>Inventory.Batch × {count}</span></div>
    <b>{focus.service} · {focus.fn}</b>
    <code>{history[0].summary}</code>
    <div className="query-rows">
      {queryOrders.map((row, i) => {
        const product = products.find(p => p.sku === row.sku)!;
        const resolved = count > (batched ? 0 : i);
        return <div key={row.id} data-resolved={resolved}>
          <b>{list ? row.id : "注文照会待ち"}</b>
          <span>{list ? row.sku : "…"}</span>
          <span>{resolved ? product.name + " · 在庫 " + product.stock : "商品照会待ち"}</span>
        </div>;
      })}
    </div>
  </div>;
}

export function ScenarioMap({ history, scenario, run, motion, focus, pinned, onChoose }: {
  history: Step[]; scenario: Scenario; run: number; motion: Motion; focus: Operation; pinned: boolean;
  onChoose: (index: number) => void;
}) {
  const step = history[history.length - 1];
  const [source, via, target] = step.route;
  const { board, mode, stage } = motion;
  const query = scenario === "graphql" || scenario === "nplus";
  const graph = via === "GraphQL";
  const hub = via === "SNS" || via === "S3" ? via : undefined;
  const committed = visibleWrites(step, stage);
  const writes = [...history.slice(0, -1).flatMap(s => s.changes), ...committed];
  const latest = (table: string) => writes.filter(c => c.table === table).at(-1)?.after;
  const order = latest("orders.orders");
  const view = latest("orders.order_view");
  const stock = latest("catalog.products")?.stock ?? (scenario === "rejected" ? 0 : 12);
  const priorStock = committed.find(c => c.table === "catalog.products")?.before?.stock;
  const reservation = latest("catalog.reservations");
  const invoice = latest("billing.invoices");
  const notice = latest("notifications.notices");
  const files = writes.filter(c => c.table === "files.file_events");
  const nodes = [
    ["Inventory", "catalog", query ? "商品 2 種" : (priorStock === undefined ? "" : priorStock + " → ") + stock + " 点", query ? "BOOK-01 · PEN-02"
      : reservation?.released ? "解除済み" : reservation?.consumed ? "消費済み" : reservation ? "引当中" : sku],
    ["Order", "orders", query ? "注文 3 件" : order?.status ?? "受付待ち",
      query ? "原本 orders" : order ? "原本 v" + order.version + " · 一覧 " + (view ? "v" + view.version : "未反映") : id],
    ["Billing", "billing", invoice?.status ?? (order?.status === "billing" ? "処理中" : "未請求"), invoice ? "請求 1 件" : "請求 0 件"],
    ["Notification", "notifications", (notice?.sequence ?? 0) + " 件", notice?.event_type ?? "通知なし"],
    ["File", "files", files.length === 2 ? "PDF + CSV" : files.length ? "PDF" : "未登録",
      files.length ? "履歴 " + files.length + " 件" : "S3 通知待ち"],
  ] as const;
  const queues = step.operations.flatMap(op => op.queue ? [op.queue] : []);
  const receiving = stage === "deliver" || stage === "queued" || stage === "consume";
  const activeNode = !pinned && stage === "broker" ? hub : !pinned && receiving ? undefined : focus.service;
  function state(node: string) {
    return { "data-lit": node === hub || step.operations.some(op => op.service === node), "data-focus": activeNode === node };
  }
  const edges = links.flatMap(([from, to, d], i) => {
    const active = from === source && to === (target ?? hub);
    if (!active && (graph || from === "ブラウザ" || to === "ブラウザ" || (query && i > 1))) return [];
    return [{ d, name: "route-" + i, flight: active ? "send" : "", selected: false }];
  });
  if (!query) {
    for (const [queue, x, , d] of subscriptions) {
      const active = queues.includes(queue);
      const selected = active && focus.queue === queue;
      const up = queue !== "notification" && queue !== "file-events";
      edges.push(
        { d, name: "to-" + queue, flight: active && hub ? "deliver" : "", selected },
        { d: up ? `M${x} 212 V184` : `M${x} 441 V469`, name: "from-" + queue, flight: active ? "consume" : "", selected },
      );
    }
  }
  const reply = stage === "reply";
  return <div ref={board} className="network" data-stage={stage} data-query={query} aria-label="サービスとデータベースの状態">
    <svg viewBox="0 0 1000 600" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <marker id="flow-arrow" viewBox="0 0 12 12" markerWidth="12" markerHeight="12"
          markerUnits="userSpaceOnUse" refX="11" refY="6" orient="auto-start-reverse">
          <polygon points="0,0 12,6 0,12" fill="var(--accent)" />
        </marker>
      </defs>
      {edges.map(({ d, name, flight, selected }) => (
        <g key={name} className={flight === "deliver" ? "receiving" : flight}
          data-selected={selected} data-moving={!!flight && (stage === flight || reply)}>
          <path id={name} d={d} markerEnd={flight && !reply ? "url(#flow-arrow)" : undefined}
            markerStart={flight && reply ? "url(#flow-arrow)" : undefined}
            data-flight={flight || undefined} />
          {flight && <path className="trail" d={d} />}
        </g>
      ))}
    </svg>
    {mode !== "manual" && edges.filter(e => e.flight).map(({ name, flight }) =>
      <div className="envelope" data-envelope={name} key={run + name} hidden aria-hidden="true">
        {flight === "send" && <span>{reply ? step.reply : step.name}</span>}
      </div>)}
    <div className="gateway-node" {...state("API Gateway")}>API Gateway</div>
    {graph ? <div className="browser-node" {...state("ブラウザ")}>ブラウザ</div>
      : <div className="flight-caption"><strong>{stageLabels[stage]}</strong><span>{step.name}</span></div>}
    {query ? queryResults(history, stage, scenario === "graphql", focus) : <>
      <div className="hub sns" {...state("SNS")}>SNS · dsl-events</div>
      <div className="hub s3" {...state("S3")}>S3 · dsl-invoices</div>
      <div className="subscriptions">
        {subscriptions.map(([queue, x, width]) => {
          const active = queues.includes(queue);
          const bottom = queue === "notification" || queue === "file-events";
          const index = step.operations.findIndex(op => op.queue === queue);
          return <button key={queue} data-queue={queue} data-lit={active} disabled={!active}
            aria-pressed={focus.queue === queue} onClick={() => onChoose(index)}
            data-focus={active && (pinned ? focus.queue === queue : receiving || focus.queue === queue)}
            style={{ left: (x - width / 2) / 10 + "%", width: width / 10 + "%", top: (bottom ? 385 : 212) / 6 + "%" }}>
            <small>SQS</small><span>{queue}</span>
          </button>;
        })}
      </div>
      <div className="network-key" aria-live="polite">
        <b>{focus.service}</b><code>{focus.fn}</code><span>{focus.action}</span>
      </div>
    </>}
    {nodes.map(([service, db, value, detail]) => {
      if (query && service !== "Order" && service !== "Inventory") return null;
      const changed = committed.some(c => c.table.startsWith(db + "."));
      return <div key={service} className={"service " + service} {...state(service)}>
        <b>{service}</b>
        <div className="db-state" key={changed ? run + "-" + value + detail : "stable"} data-changed={changed}>
          <small>{db} DB</small>
          <strong>{value}</strong><span>{detail}</span>
        </div>
      </div>;
    })}
  </div>;
}
