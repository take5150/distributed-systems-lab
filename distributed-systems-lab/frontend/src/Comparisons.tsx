import { useEffect, useRef, useState } from "react";

type Order = { id: string; status: string; version: number };
type Inspection = {
  original: Order;
  events: { event_id: string; received: boolean; data: Order }[];
};
type Batch = {
  elapsed_ms: number;
  workers: number;
  rows: {
    worker: number; reader: number; event_id: string;
    version: number; data: Record<string, unknown>; result: string;
  }[];
};
type Report = { title: string; columns: string[]; rows: (string | number)[][] };
type Trial = (show: (report: Report) => void, signal: AbortSignal) => Promise<void>;

const endpoint = "/api/lab/compare/";
const newId = () => "trial-" + crypto.randomUUID().slice(0, 13);
const post = (body: object): RequestInit => ({
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

async function read<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`HTTP ${response.status} · ${(await response.text()).slice(0, 200)}`);
  return response.json();
}

async function product(signal: AbortSignal) {
  const sku = newId().toUpperCase();
  await read(await fetch("/api/products", { ...post({ sku, name: "分散処理の比較", stock: 10 }), signal }));
  return sku;
}

async function untilReady(check: () => Promise<boolean>, signal: AbortSignal) {
  const end = Date.now() + 30000;
  do {
    signal.throwIfAborted();
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 600));
  } while (Date.now() < end);
  throw new Error("30秒以内に完了しませんでした。障害検証の設定と注文履歴を確認してください。");
}

const retry: Trial = async (show, signal) => {
  const report: Report = { title: "成功応答を破棄 → HTTP 504 → 再試行",
    columns: ["再試行", "SKU", "初回 ID", "再試行 ID", "注文", "在庫減少", "確定請求"], rows: [] };
  for (const same of [true, false]) {
    const sku = await product(signal);
    const id = newId();
    const next = same ? id : newId();
    const lost = await fetch(endpoint + "order", { ...post({ sku, id, lose_response: true }), signal });
    if (lost.status !== 504 || lost.headers.get("X-Lab-Loss") !== "1") {
      await read(lost);
      throw new Error("応答消失を確認できませんでした");
    }
    await read(await fetch(endpoint + "order", { ...post({ sku, id: next }), signal }));
    await untilReady(async () => {
      const orders = await read<Order[]>(await fetch("/api/orders", { signal }));
      const invoices = await read<{ order_id: string; status: string }[]>(await fetch("/api/invoices", { signal }));
      const { stock } = await read<{ stock: number }>(await fetch("/api/products/" + sku, { signal }));
      const matches = orders.filter(o => o.id === id || o.id === next);
      const billed = invoices.filter(i => i.status === "completed" && matches.some(o => o.id === i.order_id));
      report.rows[Number(!same)] = [same ? "同じ ID" : "新しい ID", sku, id, next, matches.length, 10 - stock, billed.length];
      show({ ...report, rows: [...report.rows] });
      return matches.length > 0 && matches.every(o => o.status === "completed");
    }, signal);
  }
};

const scale: Trial = async (show, signal) => {
  const report: Report = { title: "SQS 受信から最終削除まで",
    columns: ["プロセス数", "処理件数", "経過時間", "件/秒", "PID ごとの処理件数"], rows: [] };
  for (const mode of ["single", "triple"]) {
    const batch = await read<Batch>(await fetch(endpoint + "consumers/" + mode, { method: "POST", signal }));
    const counts = new Map<number, number>();
    for (const { worker } of batch.rows) counts.set(worker, (counts.get(worker) ?? 0) + 1);
    report.rows.push([batch.workers, batch.rows.length, batch.elapsed_ms + " ms",
      (1000 * batch.rows.length / batch.elapsed_ms).toFixed(1),
      [...counts].map(([pid, n]) => `${pid} → ${n}件`).join(" / ")]);
    show({ ...report, rows: [...report.rows] });
  }
};

const reverse: Trial = async (show, signal) => {
  const sku = await product(signal);
  const id = newId();
  await read(await fetch("/api/orders", { ...post({ sku, id, quantity: 1, manual_projection: true }), signal }));
  const path = "/api/lab/orders/" + id;
  const report: Report = { title: id + " · 全3版の受信待ち",
    columns: ["反映順", "受信イベント", "版チェックなし（参考）", "実際の一覧"], rows: [] };
  show(report);
  await untilReady(async () => {
    const { events, original } = await read<Inspection>(await fetch(path, { signal }));
    const received = events.filter(e => e.received).sort((a, b) => b.data.version - a.data.version);
    if (original.status !== "completed" || received.length !== 3) return false;
    const replay = await read<{event_id: string; data: Order; view: Order}[]>(
      await fetch(endpoint + "reverse/" + id, { method: "POST", signal }));
    const rows = replay.map(({event_id, data, view}, index) =>
      [index + 1, event_id, `v${data.version} · ${data.status}`, `v${view.version} · ${view.status}`]);
    show({ ...report, title: id + " · 原本 v" + original.version, rows });
    return true;
  }, signal);
};

const cascade: Trial = async (show, signal) => {
  const sku = await product(signal);
  const report: Report = { title: sku + " · Inventory → Order → Gateway",
    columns: ["注文 ID", "指定遅延", "HTTP", "結果", "応答時間", "注文の現状"], rows: [] };
  for (const delay_ms of [0, 600, 1400, 1600, 1800, 0]) {
    const id = newId();
    const start = performance.now();
    const response = await fetch(endpoint + "order", { ...post({ sku, id, delay_ms }), signal });
    const duration = Math.round(performance.now() - start);
    if (![201, 504, 503].includes(response.status)) await read(response);
    const body = await response.json();
    report.rows.push([id, delay_ms + " ms", response.status, body.grpc_code ?? body.status, duration + " ms", "照会待ち"]);
    show({ ...report, rows: [...report.rows] });
  }
  await untilReady(async () => {
    const orders = await read<Order[]>(await fetch("/api/orders", { signal }));
    const rows = report.rows.map(row => [...row.slice(0, 5), orders.find(o => o.id === row[0])?.status ?? "未確認"]);
    show({ ...report, rows });
    return rows.every(row => row[5] === "completed");
  }, signal);
};

const contract: Trial = async (show, signal) => {
  const { rows } = await read<Batch>(await fetch(endpoint + "consumers/contract", { method: "POST", signal }));
  const old = rows.filter(r => r.reader === 1).sort((a, b) => a.version - b.version ||
    Object.keys(a.data).length - Object.keys(b.data).length);
  show({ title: "同じイベントを新旧の Consumer が受信",
    columns: ["契約", "data", "旧 Consumer", "新 Consumer"],
    rows: old.map(r => [`v${r.version}`, JSON.stringify(r.data), r.result,
      rows.find(n => n.reader === 2 && n.event_id === r.event_id)?.result ?? "未受信"]) });
};

const lessons: [string, string, string, Trial][] = [
  ["応答消失", "注文が成功しても応答が届かなかったら、再試行で請求は何件になる？",
    "Gateway が注文成功後に 504 を返します。同じ ID と新しい ID で再試行します。専用商品2件、注文計3件を作成します。", retry],
  ["水平分散", "同じ9件の処理を、1プロセスと3プロセスで分けると？",
    "一時 SQS キューを複数の Consumer が取り合います。1件の模擬処理は250 ms。起動時間を除いて計測します。", scale],
  ["順序逆転", "完了後に受付イベントを反映すると、一覧も受付に戻る？",
    "専用商品と注文を1件作成します。一時 SQS キューで受信済みイベントの ID を v3 → v2 → v1 の順に再配送し、一覧へ反映します。", reverse],
  ["障害の連鎖", "在庫引当が1.2秒を超えると、最後の遅延なしの注文はどうなる？",
    "専用商品1件と注文6件を作成します。3回の連続失敗で共通の Circuit Breaker が開き、他の注文も約5秒間影響を受けます。", cascade],
  ["契約変更", "項目の追加と名前の変更で、旧 Consumer の結果はどう違う？",
    "一時 SQS キュー2本で新旧の読者に同じ3件を配信します。新しい読者は quantity と v2 の units を解釈できます。", contract],
];

export function Comparisons() {
  const [selected, select] = useState(0);
  const [reports, update] = useState<Record<number, Report>>({});
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<number, string>>({});
  const error = errors[selected];
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const [, question, explanation, trial] = lessons[selected];
  const report = reports[selected];

  async function run() {
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setErrors(previous => ({ ...previous, [selected]: "" }));
    update(previous => {
      const copy = { ...previous };
      delete copy[selected];
      return copy;
    });
    try {
      await trial(result => update(previous => ({ ...previous, [selected]: result })), controller.signal);
    } catch (e) {
      setErrors(previous => ({ ...previous, [selected]: String(e) }));
    } finally {
      setBusy(false);
    }
  }

  return <div className="comparisons">
    <div className="actions" role="group" aria-label="比較する実験">
      {lessons.map(([label], index) => <button key={label} disabled={busy}
        aria-pressed={selected === index} className={selected === index ? "primary" : ""}
        onClick={() => select(index)}>{index + 1} · {label}</button>)}
    </div>
    <section className="panel">
      <div className="panelhead"><h2>{question}</h2></div>
      <div className="labbody">
        <p>{explanation}</p>
        <div className="actions">
          <button className="primary" disabled={busy} onClick={run}>{busy ? "計測中…" : "比較を実行"}</button>
          <small>ローカルで実行します。作成した商品・注文・請求ファイルは残ります。</small>
        </div>
      </div>
      {error && <div role="alert">{error}</div>}
    </section>
    {report && <section className="panel">
      <div className="panelhead"><h2>{report.title}</h2>
        <small role="status">{busy ? "観察中" : error ? "中断" : "計測完了"}</small></div>
      <div className="scroll">
        <table><thead><tr>{report.columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
          <tbody>{report.rows.map((row, i) => <tr key={i}>{row.map((value, j) =>
            <td key={j}>{value}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </section>}
  </div>;
}
