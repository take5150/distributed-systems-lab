import { useEffect, useRef, useState } from "react";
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

const topics = {
  order: {
    title: "注文と在庫引当",
    question: "注文の応答はどこまで待つ？",
    transaction:
      "Create が orders に reserving を保存してコミット。reserve_pending は次の Order トランザクションで注文行をロックし、Inventory の Reserve を待ちます。Reserve は別の DB で引当、在庫減算、inventory.reserved の Outbox 登録をまとめてコミットします。",
    message:
      "BFF は POST /api/orders を Create RPC に変換します。引当成功後、Order は accepted への更新と order.created の Outbox 登録をコミットして応答します。同じ注文 ID の引当は Reserve で照合します。",
    functions: ["create_order", "Create", "reserve_pending", "Reserve", "transition"],
  },
  outbox: {
    title: "Outbox",
    question: "注文の保存直後に SNS が止まったら？",
    transaction:
      "transition と enqueue は同じ DB 接続を使います。Relay は別トランザクションで未送信の行を FOR UPDATE SKIP LOCKED で取得し、SNS の応答後に sent_at を記録します。",
    message:
      "event が event_id、aggregate_id、correlation_id と data を作り、publish が event_type を SNS の属性に設定します。送信後、sent_at のコミット前に停止すると同じ event_id で再送されます。direct の order.created は注文コミット後に直接発行されます。",
    functions: ["transition", "event", "enqueue", "relay", "publish", "reserve_pending"],
  },
  delivery: {
    title: "イベント配送",
    question: "どのイベントがどのキューに届く？",
    transaction:
      "consume は各キューのハンドラーを呼び、DB コミットを含む処理が終わってから SQS の DeleteMessage を呼びます。",
    message:
      "configure が SNS 購読ごとに event_type のフィルターと RawMessageDelivery を設定します。失敗時はメッセージを残して可視性タイムアウトを延ばします。受信上限に達したメッセージは専用 DLQ に移ります。",
    functions: ["configure", "publish", "consume", "workers"],
  },
  billing: {
    title: "請求",
    question: "請求の途中で停止したら、どこから再開する？",
    transaction:
      "bill は請求 DB で注文単位のロックを取り、既存の請求を照合します。ClaimBilling は Order DB で別にコミットし、S3 への保存も個別に確定します。請求行と結果イベントの Outbox は請求 DB で同時にコミットします。",
    message:
      "billing キューの order.created が起点です。S3 の PDF/CSV は注文 ID から作った固定キーで照合し、再処理時に既存ファイルを再利用します。Billing の Relay が billing.completed または billing.failed を発行します。",
    functions: ["bill", "ClaimBilling", "put_once", "enqueue", "consume"],
  },
  saga: {
    title: "Saga",
    question: "請求結果で誰が注文と在庫を更新する？",
    transaction:
      "Order は on_result で注文行をロックし、状態と Outbox を更新します。在庫を戻す Release は Inventory DB で引当解除、在庫加算、inventory.released の Outbox 登録をまとめてコミットします。",
    message:
      "billing.completed で Order は completed に進み、Inventory は引当を消費済みにします。billing.failed では Orchestration が Release RPC を呼び、Choreography では Inventory が失敗イベントを受けて解除し、Order が inventory.released を受けて補償を確定します。",
    functions: ["on_result", "settle", "Release", "transition", "consume"],
  },
  cqrs: {
    title: "CQRS",
    question: "新しい版の後に古い版が届いたら？",
    transaction:
      "project は自動投影なら order_view、手動投影なら projection_inbox を更新してコミットします。手動で反映すると ApplyEvent が受信済みデータを読み、別トランザクションで order_view を更新します。",
    message:
      "order-view キューには版付きの注文スナップショットが届きます。apply_projection の SQL は版が進む場合に更新します。読取 API は Projection を呼ぶと order_view を参照します。",
    functions: ["project", "ApplyEvent", "apply_projection", "orders", "Projection", "consume"],
  },
  notification: {
    title: "通知",
    question: "同じイベントが届くと通知は増える？",
    transaction:
      "notify は通知 DB で連番の採番を直列化し、event_id の一意制約を使って notices に保存します。",
    message:
      "notification キューは注文、請求結果、在庫引当・解除のイベントを受け取ります。注文の追跡画面で Outbox と通知の event_id を照合できます。",
    functions: ["notify", "configure", "consume"],
  },
  file: {
    title: "ファイル",
    question: "S3 の変更をどう記録する？",
    transaction:
      "record_events はオブジェクトのキー、版、イベント名、sequencer を組み合わせて File DB の file_events に重複を防いで記録します。",
    message:
      "S3 のオブジェクト作成通知は file-events キューに届きます。PDF/CSV の保存をきっかけに、File Worker が通知を受信して履歴を記録します。",
    functions: ["record_events", "configure", "put_once", "consume"],
  },
};

type Topic = keyof typeof topics;
type OpenSource = (topic: Topic, name?: string) => void;

function ArchitectureMap({ open }: { open: OpenSource }) {
  const subscribers = [
    ["billing", "Billing · billing DB", "order.created", "billing", "bill"],
    ["order-results", "Order · orders DB", "請求結果 / inventory.released", "saga", "on_result"],
    ["inventory-saga", "Inventory · catalog DB", "請求結果", "saga", "settle"],
    ["order-view", "Order · order_view / projection_inbox", "注文イベント", "cqrs", "project"],
    ["notification", "Notification · notifications DB", "注文 / 請求結果 / 引当・解除", "notification", "notify"],
  ] as const;

  return (
    <Frame title="システム構成と処理の流れ">
      <p>同期で受け付け、キューを介して処理を続けます。図の各ボタンから対応する実装を開けます。</p>
      <div className="system-map">
        <h3>同期リクエスト · 注文の入口から在庫引当まで</h3>
        <div className="map-route">
          <div className="map-client">ブラウザ</div>
          <span className="map-edge">REST</span>
          <button onClick={() => open("order", "create_order")}>BFF</button>
          <span className="map-edge">gRPC Create</span>
          <button onClick={() => open("order", "Create")}>
            Order<small>orders DB</small>
          </button>
          <span className="map-edge">gRPC Reserve</span>
          <button onClick={() => open("order", "Reserve")}>
            Inventory<small>catalog DB</small>
          </button>
        </div>

        <h3>非同期イベント · Outbox から SNS と SQS へ</h3>
        <div className="map-publisher">
          <button onClick={() => open("outbox", "relay")}>
            Outbox / Relay<small>Order・Inventory・Billing</small>
          </button>
          <span className="map-edge async">Publish</span>
          <button onClick={() => open("delivery", "configure")}>
            SNS · dsl-events<small>event_type で購読先を選択</small>
          </button>
        </div>
        <ul className="map-fanout" aria-label="SNS の SQS 購読先">
          {subscribers.map(([queue, consumer, events, topic, name]) => (
            <li key={queue}>
              <small>{events}</small>
              <button onClick={() => open(topic, name)}>
                {queue}<small>{consumer}</small>
              </button>
            </li>
          ))}
        </ul>

        <h3>請求ファイル · S3 の作成通知</h3>
        <div className="map-publisher">
          <button onClick={() => open("billing", "put_once")}>Billing</button>
          <span className="map-edge">PDF / CSV</span>
          <div className="map-client">S3</div>
          <span className="map-edge async">SQS · file-events</span>
          <button onClick={() => open("file", "record_events")}>
            File<small>files DB</small>
          </button>
        </div>
      </div>
    </Frame>
  );
}

function Reader({
  selection,
  open,
}: {
  selection: { topic: Topic; name: string };
  open: OpenSource;
}) {
  const [sources, setSources] = useState<Record<string, Snippet>>({});
  const [error, setError] = useState("");
  const { topic, name } = selection;
  const lesson = topics[topic];
  const snippet = sources[name];
  useEffect(() => {
    api<Record<string, Snippet>>("/api/lab/sources")
      .then(setSources)
      .catch((e) => setError(String(e)));
  }, []);
  return (
    <Frame title="実装を読む">
      <div className="topics">
        {(Object.keys(topics) as Topic[]).map((key) => (
          <button
            key={key}
            aria-pressed={key === topic}
            onClick={() => open(key)}
          >
            {topics[key].title}
          </button>
        ))}
      </div>
      <h3>{lesson.question}</h3>
      <dl className="source-guide">
        <dt>トランザクション境界</dt>
        <dd>{lesson.transaction}</dd>
        <dt>メッセージ・RPC</dt>
        <dd>{lesson.message}</dd>
      </dl>
      <div className="actions">
        {lesson.functions.map((fn) => (
          <button
            className="mono"
            key={fn}
            aria-pressed={fn === name}
            onClick={() => open(topic, fn)}
          >
            {fn}
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {!error && !snippet && <p role="status">ソースを読み込み中</p>}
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
  const [selection, setSelection] = useState<{ topic: Topic; name: string }>({
    topic: "order",
    name: topics.order.functions[0],
  });
  const reader = useRef<HTMLDivElement>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [sku, setSku] = useState("");
  const [id, setId] = useState("");
  const [state, setState] = useState<Inspection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [feedback, setFeedback] = useState("");

  function openSource(topic: Topic, name = topics[topic].functions[0]) {
    setSelection({ topic, name });
  }

  function openFromMap(topic: Topic, name?: string) {
    openSource(topic, name);
    reader.current?.focus();
    reader.current?.scrollIntoView({ block: "start" });
  }

  // 商品一覧と注文一覧は別々の HTTP API。選択肢をまとめて用意するため並行して取得する。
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
    // 注文受付後も Worker の処理は進む。選択中の注文を定期取得し、原本・取込履歴・通知の変化を表示する。
    // この画面の更新は HTTP のポーリング。注文・請求・通知画面では WebSocket も使う。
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
    // 先に ID を決めると、応答がエラーでも処理途中で保存された注文を同じ ID で探せる。
    // manual_projection は読取モデルへの反映を手動にする指定。請求や通知は通常どおり進む。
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

  // この操作は注文 ID と受信済みのイベント ID を送る。バックエンドが保存済みのデータを読み、ビューを更新する。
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
      <ArchitectureMap open={openFromMap} />
      <div ref={reader} tabIndex={-1} aria-label="実装を読む">
        <Reader selection={selection} open={openSource} />
      </div>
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
    </div>
  );
}
