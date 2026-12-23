import { useEffect, useState } from "react";
import { api, Frame, json, type Notice, type Order } from "./laboratory";

type OrderEvent = {
  event_id: string;
  event_type: string;
  data: Order;
  attempt: number;
  sent: boolean;
  received: boolean;
};
type Inspection = {
  original: Order;
  projection?: Order;
  manual_projection: boolean;
  events: OrderEvent[];
  notices: Notice[] | null;
};
type Product = { sku: string; name: string; stock: number };
type Snippet = { file: string; line: number; code: string };

const topics = [
  {
    title: "注文と在庫引当",
    question: "注文の応答はどこまで待つ？",
    guide:
      "Create は注文を reserving で保存します。reserve_pending が在庫引当の応答を待ち、成功すると accepted に進めます。請求はこの後に別の Worker が処理します。",
    functions: ["create_order", "Create", "reserve_pending"],
  },
  {
    title: "Outbox",
    question: "注文の保存直後に SNS が止まったら？",
    guide:
      "transition と enqueue に同じ db を渡すので、状態変更と送信予定が一緒に確定します。relay は未送信の行を選び、失敗すると次の試行時刻を延ばします。送信済みの記録前に停止すると再送が起こり得ます。",
    functions: ["transition", "enqueue", "relay", "publish"],
  },
  {
    title: "イベント駆動",
    question: "同じ注文を請求と通知が独立して処理できるのはなぜ？",
    guide:
      "SNS は order.created を billing・notification・order-view の別々の SQS キューへ配信します。consume が処理成功後にメッセージを削除する位置と、bill と notify が重複を防ぐ条件を探してみましょう。",
    functions: ["consume", "bill", "notify", "workers"],
  },
  {
    title: "Saga",
    question: "請求に失敗したら、誰が在庫を戻す？",
    guide:
      "bill が発行した billing.failed を on_result が受信します。orchestration では Order が Release を呼び、choreography では Inventory が失敗イベントに反応します。補償後の状態は compensated です。",
    functions: ["bill", "on_result", "settle"],
  },
  {
    title: "CQRS",
    question: "新しい版の後に古い版が届いたら？",
    guide:
      "project が受け取るデータは、その版の注文全体です。演習では受信記録から ApplyEvent を呼び、通常注文と同じ SQL で投影します。WHERE の条件と、一覧で Projection を選ぶ分岐を確認しましょう。",
    functions: [
      "project",
      "ApplyEvent",
      "apply_projection",
      "orders",
      "Projection",
    ],
  },
];

function Reader() {
  const [sources, setSources] = useState<Record<string, Snippet>>({});
  const [error, setError] = useState("");
  const [topic, setTopic] = useState(topics[0]);
  const [name, setName] = useState(topic.functions[0]);
  const snippet = sources[name];
  useEffect(() => {
    api<Record<string, Snippet>>("/api/lab/sources")
      .then(setSources)
      .catch((e) => setError(String(e)));
  }, []);
  return (
    <Frame title="実装を読む">
      <div className="topics">
        {topics.map((item) => (
          <button
            key={item.title}
            aria-pressed={item === topic}
            onClick={() => {
              setTopic(item);
              setName(item.functions[0]);
            }}
          >
            {item.title}
          </button>
        ))}
      </div>
      <h3>{topic.question}</h3>
      <p>{topic.guide}</p>
      <div className="actions">
        {topic.functions.map((fn) => (
          <button
            className="mono"
            key={fn}
            aria-pressed={fn === name}
            onClick={() => setName(fn)}
          >
            {fn}
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {snippet && (
        <div className="source">
          <code>
            {snippet.file} · L{snippet.line}
          </code>
          <pre key={name} tabIndex={0}>
            {snippet.code.split("\n").map((line, i) => (
              <span key={i}>
                <i aria-hidden="true">{snippet.line + i}</i>
                {line}
                {"\n"}
              </span>
            ))}
          </pre>
        </div>
      )}
    </Frame>
  );
}

function Snapshot({ title, order }: { title: string; order?: Order }) {
  return (
    <div>
      <small>{title}</small>
      <strong>
        {order ? order.status + " · v" + order.version : "未反映"}
      </strong>
    </div>
  );
}

function OrderTrace({
  state,
  busy,
  apply,
}: {
  state: Inspection;
  busy: boolean;
  apply: (event: OrderEvent) => void;
}) {
  const {
    original,
    projection,
    events,
    notices,
    manual_projection: manual,
  } = state;
  const diff = original.version - (projection?.version ?? 0);
  return (
    <>
      <div className="snapshots">
        <Snapshot title="書込モデル · orders" order={original} />
        <Snapshot title="読取モデル · order_view" order={projection} />
        <div>
          <small>版の差</small>
          <strong className={diff ? "lag" : "up"}>
            {projection && !diff ? "一致" : diff + " 版"}
          </strong>
        </div>
      </div>
      {manual && (
        <p className="hint">
          まず v1 を反映し、次に最新版を選びます。最後に v1
          を再適用して、読取モデルの版を確認しましょう。
        </p>
      )}
      <h3>Order の Outbox → SNS → SQS（order-view）</h3>
      {!manual && (
        <small>
          通常注文は自動投影です。direct 発行の order.created は Outbox
          を経由しません。
        </small>
      )}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>版</th>
              <th>イベント</th>
              <th>送信</th>
              {manual && <th>手動投影</th>}
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.event_id}>
                <td>v{event.data.version}</td>
                <td>
                  <details>
                    <summary>{event.event_type}</summary>
                    <code>{event.event_id}</code>
                    <pre>{JSON.stringify(event.data, null, 2)}</pre>
                  </details>
                </td>
                <td>
                  {event.sent ? "送信済み" : "送信待ち"}
                  {event.attempt > 0 && "（失敗 " + event.attempt + " 回）"}
                </td>
                {manual && (
                  <td>
                    <button
                      disabled={busy || !event.received}
                      onClick={() => apply(event)}
                    >
                      {event.received
                        ? "v" + event.data.version + " を反映"
                        : "受信待ち"}
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!events.length && <p>この注文の Outbox 記録はありません。</p>}
      <h3>Notification が受け取ったイベント</h3>
      <small>
        通知 DB の記録順です。イベントを開くと ID と内容を照合できます。
      </small>
      {notices === null ? (
        <p role="alert">通知サービスに接続できません。</p>
      ) : !notices.length ? (
        <p>通知待ち</p>
      ) : (
        notices.map((notice) => (
          <details className="notice" key={notice.event_id}>
            <summary>
              #{notice.sequence}　{notice.event_type}
            </summary>
            <code>{notice.event_id}</code>
            <pre>{notice.detail}</pre>
          </details>
        ))
      )}
    </>
  );
}

export function ArchitectureLab() {
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [sku, setSku] = useState("");
  const [id, setId] = useState("");
  const [state, setState] = useState<Inspection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [feedback, setFeedback] = useState("");

  async function loadOptions(preferredId?: string) {
    const [items, history] = await Promise.all([
      api<Product[]>("/api/products"),
      api<Order[]>("/api/orders"),
    ]);
    setProducts(items);
    setSku(
      (prev) =>
        items.find((p) => p.sku === prev && p.stock)?.sku ??
        items.find((p) => p.stock)?.sku ??
        "",
    );
    setOrders(history);
    setId(
      (prev) =>
        history.find((o) => o.id === preferredId)?.id ||
        history.find((o) => o.id === prev)?.id ||
        history.find((o) => o.id.startsWith("learn-"))?.id ||
        "",
    );
  }

  useEffect(() => {
    loadOptions().catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (!id || busy) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await api<Inspection>("/api/lab/orders/" + id);
        if (stopped) return;
        setState(next);
        setReadError("");
      } catch (e) {
        if (!stopped) setReadError(String(e));
      }
      if (!stopped) timer = setTimeout(refresh, 1500);
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [id, busy]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setFeedback("");
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function create() {
    const orderId = "learn-" + crypto.randomUUID();
    void run(async () => {
      try {
        await api(
          "/api/orders",
          json("POST", {
            id: orderId,
            sku,
            quantity: 1,
            manual_projection: true,
          }),
        );
      } finally {
        // 引当失敗でも注文が保存されていれば rejected を観察できる。
        await loadOptions(orderId);
      }
    });
  }

  function apply(event: OrderEvent) {
    void run(async () => {
      const result = await api<Order>(
        "/api/lab/orders/" + id + "/projection/" + event.event_id,
        { method: "POST" },
      );
      const version = event.data.version;
      const current = state?.projection?.version;
      setState((prev) => prev && { ...prev, projection: result });
      if (version < result.version) {
        setFeedback(
          "v" +
            version +
            " は古いため、v" +
            result.version +
            " を維持しました。",
        );
      } else if (current === version) {
        setFeedback(
          "同じ版を再適用しました。読取モデルは v" + version + " のままです。",
        );
      } else {
        setFeedback("読取モデルに v" + version + " を反映しました。");
      }
    });
  }

  return (
    <div className="architecture">
      <Frame title="イベント駆動と CQRS を試す">
        <p>
          商品を1点注文して、請求と通知が進む間に書込モデルと読取モデルを比べます。演習注文の投影は手動です。
        </p>
        <div className="actions">
          <label>
            商品
            <select
              aria-label="商品"
              value={sku}
              disabled={busy}
              onChange={(e) => setSku(e.target.value)}
            >
              {products.map((p) => (
                <option key={p.sku} value={p.sku} disabled={!p.stock}>
                  {p.sku} · {p.name}（在庫 {p.stock}）
                </option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={!sku || busy} onClick={create}>
            演習注文を作成
          </button>
          <button disabled={busy} onClick={() => run(loadOptions)}>
            一覧を更新
          </button>
        </div>
        {!sku && (
          <p>
            在庫のある商品を「商品台帳」で登録するか、make seed
            を実行してください。
          </p>
        )}
        <label>
          追跡する注文
          <select
            aria-label="追跡する注文"
            value={id}
            disabled={busy}
            onChange={(e) => {
              setId(e.target.value);
              setFeedback("");
              setError("");
              setReadError("");
            }}
          >
            <option value="" disabled>
              注文を選択
            </option>
            {orders.map((o) => (
              <option key={o.id} value={o.id}>
                {o.sku} · {o.id}
              </option>
            ))}
          </select>
        </label>
        {error && <p role="alert">{error}</p>}
      </Frame>
      <div className={id ? "workbench" : undefined}>
        {id && (
          <Frame title="注文の追跡 · 自動更新">
            {readError && <p role="alert">更新失敗　{readError}</p>}
            {feedback && (
              <p className="hint" role="status">
                {feedback}
              </p>
            )}
            {state?.original.id === id && (
              <OrderTrace state={state} busy={busy} apply={apply} />
            )}
          </Frame>
        )}
        <Reader />
      </div>
    </div>
  );
}
