import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

type Row = Record<string, string | number | boolean>;
export type Order = {
  id: string;
  sku: string;
  quantity: number;
  status: string;
  version: number;
  saga: string;
};
export type Notice = {
  event_id: string;
  sequence: number;
  order_id: string;
  event_type: string;
  detail: string;
};
type FileItem = { key: string; size: number };
type Switches = Record<string, Record<string, boolean> | null>;

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(`HTTP ${res.status} · ${await res.text()}`);
  return res.status === 204 ? (undefined as T) : res.json();
}
export function json(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}
export function Frame({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <div className="panelhead">
        <h2>{title}</h2>
      </div>
      <div className="labbody">{children}</div>
    </section>
  );
}
function Result({ value }: { value: unknown }) {
  return value == null ? null : (
    <pre className="result" aria-live="polite">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}
function Table({
  columns,
  rows,
}: {
  columns: [string, string][];
  rows: Row[];
}) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {columns.map(([k, h]) => (
              <th key={k}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map(([k]) => (
                <td key={k}>{String(r[k] ?? "")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <p className="muted">記録はありません</p>}
    </div>
  );
}
function useAction() {
  const [result, setResult] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      setResult(await fn());
    } catch (e) {
      setResult(String(e));
    } finally {
      setBusy(false);
    }
  }
  return { result, busy, act };
}
function useNotifications(onNotice?: (n: Notice) => void) {
  const [events, setEvents] = useState<Notice[]>([]),
    [status, setStatus] = useState("接続中"),
    [pong, setPong] = useState("");
  const socket = useRef<WebSocket | null>(null),
    callback = useRef(onNotice);
  callback.current = onNotice;
  useEffect(() => {
    let stopped = false,
      cursor = 0,
      retry = 500,
      timer: ReturnType<typeof setTimeout>;
    function connect() {
      if (stopped) return;
      const ws = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/api/ws?after=" +
          cursor,
      );
      socket.current = ws;
      ws.onopen = () => {
        setStatus("接続済み");
        retry = 500;
      };
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === "pong") {
          setPong(String(msg.data));
          return;
        }
        const n: Notice = msg.data;
        if (n.sequence <= cursor) return;
        cursor = n.sequence;
        setEvents((prev) => [n, ...prev].slice(0, 100));
        callback.current?.(n);
      };
      ws.onclose = () => {
        if (!stopped) {
          setStatus("再接続待ち");
          timer = setTimeout(connect, retry);
          retry = Math.min(8000, retry * 2);
        }
      };
    }
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket.current?.close();
    };
  }, []);
  return {
    events,
    status,
    pong,
    ping: () => socket.current?.readyState === 1 && socket.current.send("ping"),
    reconnect: () => socket.current?.close(),
  };
}

export function Operations() {
  const [orders, setOrders] = useState<Order[]>([]),
    [bills, setBills] = useState<Row[]>([]),
    [products, setProducts] = useState<{ sku: string; name: string }[]>([]);
  const [sku, setSku] = useState(""),
    [n, setN] = useState(1),
    [delivery, setDelivery] = useState("outbox"),
    [saga, setSaga] = useState("orchestration"),
    [projected, setProjected] = useState(false);
  const [loadError, setLoadError] = useState("");
  const { result, act, busy } = useAction();
  const reload = useCallback(async () => {
    try {
      const [o, b, ps] = await Promise.all([
        api<Order[]>("/api/orders?projected=" + projected),
        api<Row[]>("/api/invoices"),
        api<{ sku: string; name: string }[]>("/api/products"),
      ]);
      setOrders(o);
      setBills(b);
      setProducts(ps);
      setSku((old) => old || ps[0]?.sku || "");
      setLoadError("");
    } catch (e) {
      setLoadError(String(e));
    }
  }, [projected]);
  useEffect(() => {
    void reload();
  }, [reload]);
  const notices = useNotifications();
  useEffect(() => {
    if (!notices.events.length) return;
    const t = setTimeout(() => void reload(), 200);
    return () => clearTimeout(t);
  }, [notices.events, reload]);
  return (
    <>
      <Frame title="注文登録">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              const o = await api<Order>(
                "/api/orders",
                json("POST", { sku, quantity: n, delivery, saga }),
              );
              await reload();
              return o;
            });
          }}
        >
          <label>
            商品
            <select
              aria-label="商品"
              value={sku}
              onChange={(e) => setSku(e.target.value)}
              required
            >
              {products.map((p) => (
                <option key={p.sku} value={p.sku}>
                  {p.sku} · {p.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            数量
            <input
              type="number"
              required
              min={1}
              value={n}
              onChange={(e) => setN(+e.target.value)}
            />
          </label>
          <label>
            イベント発行
            <select
              value={delivery}
              onChange={(e) => setDelivery(e.target.value)}
            >
              <option>outbox</option>
              <option>direct</option>
            </select>
          </label>
          <label>
            補償方式
            <select value={saga} onChange={(e) => setSaga(e.target.value)}>
              <option>orchestration</option>
              <option>choreography</option>
            </select>
          </label>
          <button className="primary" disabled={busy || !sku}>
            注文を登録
          </button>
        </form>
        <Result value={result} />
      </Frame>
      <Frame title="注文一覧">
        <div className="actions">
          <button onClick={reload}>一覧更新</button>
          <label>
            照会モデル
            <select
              value={String(projected)}
              onChange={(e) => setProjected(e.target.value === "true")}
            >
              <option value="false">書込モデル</option>
              <option value="true">CQRS 投影</option>
            </select>
          </label>
        </div>
        <Result value={loadError || null} />
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {["注文 ID", "SKU", "数量", "状態", "版", "操作"].map((s) => (
                  <th key={s}>{s}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td>{o.id}</td>
                  <td>{o.sku}</td>
                  <td>{o.quantity}</td>
                  <td>{o.status}</td>
                  <td>{o.version}</td>
                  <td>
                    <button
                      disabled={busy || o.status !== "accepted"}
                      onClick={() =>
                        act(async () => {
                          const r = await api(
                            "/api/orders/" + o.id + "/cancel",
                            { method: "POST" },
                          );
                          await reload();
                          return r;
                        })
                      }
                    >
                      キャンセル
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Frame>
      <Frame title="請求一覧">
        <Table
          columns={[
            ["order_id", "注文 ID"],
            ["status", "請求状態"],
            ["pdf", "PDF キー"],
            ["csv", "CSV キー"],
          ]}
          rows={bills}
        />
      </Frame>
      <Frame title="通知履歴">
        <p>WebSocket · {notices.status}</p>
        <Table
          columns={[
            ["sequence", "連番"],
            ["order_id", "対象 ID"],
            ["event_type", "イベント"],
          ]}
          rows={notices.events}
        />
      </Frame>
    </>
  );
}

export function FileLab() {
  const [items, setItems] = useState<FileItem[]>([]),
    [events, setEvents] = useState<Row[]>([]),
    [file, setFile] = useState<File | null>(null),
    [key, setKey] = useState("");
  const { result, busy, act } = useAction();
  const reload = useCallback(async () => {
    const [files, history] = await Promise.all([
      api<FileItem[]>("/api/files"),
      api<Row[]>("/api/files/events"),
    ]);
    setItems(files);
    setEvents(history);
  }, []);
  useEffect(() => {
    void act(async () => {
      await reload();
      return null;
    });
  }, [reload]);
  const args = (k: string) => "?key=" + encodeURIComponent(k);
  return (
    <>
      <Frame title="ファイルをアップロード">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (file)
              void act(async () => {
                const r = await api("/api/files" + args(key), {
                  method: "PUT",
                  body: file,
                  headers: {
                    "Content-Type": file.type || "application/octet-stream",
                  },
                });
                await reload();
                return r;
              });
          }}
        >
          <label>
            ファイル（8 MiB まで）
            <input
              type="file"
              required
              onChange={(e) => {
                const f = e.target.files?.[0] || null;
                setFile(f);
                if (f) setKey("uploads/" + f.name);
              }}
            />
          </label>
          <label>
            オブジェクトキー
            <input
              value={key}
              required
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
          <button disabled={busy || !file}>アップロード</button>
        </form>
        <Result value={result} />
      </Frame>
      <Frame title="オブジェクト一覧">
        <button
          onClick={() =>
            act(async () => {
              await reload();
              return null;
            })
          }
        >
          一覧・通知を更新
        </button>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>キー</th>
                <th>バイト数</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((f) => (
                <tr key={f.key}>
                  <td>{f.key}</td>
                  <td>{f.size}</td>
                  <td>
                    <div className="actions">
                      <a href={"/api/files/content" + args(f.key)} download>
                        ダウンロード
                      </a>
                      <button
                        onClick={() =>
                          act(() => api("/api/files/metadata" + args(f.key)))
                        }
                      >
                        メタデータ
                      </button>
                      <button
                        onClick={() =>
                          act(() => api("/api/files/url" + args(f.key)))
                        }
                      >
                        署名 URL
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => {
                          if (confirm(f.key + " を削除しますか？"))
                            void act(async () => {
                              await api("/api/files" + args(f.key), {
                                method: "DELETE",
                              });
                              await reload();
                              return "削除しました";
                            });
                        }}
                      >
                        削除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Frame>
      <Frame title="S3 イベント履歴">
        <Table
          columns={[
            ["key", "キー"],
            ["version", "バージョン"],
            ["event", "イベント"],
          ]}
          rows={events}
        />
      </Frame>
    </>
  );
}

export function QueueLab({ names }: { names: string[] }) {
  const [name, setName] = useState("lab.fifo"),
    [body, setBody] = useState('{"message":"hello"}'),
    [delay, setDelay] = useState(0),
    [receipt, setReceipt] = useState("");
  const { result, busy, act } = useAction();
  const path = "/api/lab/queues/" + name;
  return (
    <Frame title="SQS メッセージ操作">
      <div className="actions">
        <label>
          キュー
          <select
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setReceipt("");
            }}
          >
            {names.map((q) => (
              <option key={q}>{q}</option>
            ))}
          </select>
        </label>
        <label>
          遅延秒
          <input
            type="number"
            min={0}
            max={900}
            value={delay}
            onChange={(e) => setDelay(+e.target.value)}
          />
        </label>
      </div>
      <label>
        メッセージ本文
        <textarea value={body} onChange={(e) => setBody(e.target.value)} />
      </label>
      <div className="actions">
        <button
          disabled={busy}
          onClick={() =>
            act(() => api(path + "/send", json("POST", { body, delay })))
          }
        >
          送信
        </button>
        <button disabled={busy} onClick={() => act(() => api(path + "/peek"))}>
          非破壊で本文を確認
        </button>
        <button
          disabled={busy}
          onClick={() =>
            act(async () => {
              const rows = await api<{ ReceiptHandle: string }[]>(
                path + "/receive",
                { method: "POST" },
              );
              setReceipt(rows[0]?.ReceiptHandle || "");
              return rows;
            })
          }
        >
          実際に受信（可視性が変化）
        </button>
        <button
          disabled={busy || !receipt}
          onClick={() =>
            act(async () => {
              const r = await api(path + "/delete", json("POST", { receipt }));
              setReceipt("");
              return r;
            })
          }
        >
          受信したメッセージを削除
        </button>
        <button
          disabled={busy || !name.includes("-dlq")}
          onClick={() => act(() => api(path + "/redrive", { method: "POST" }))}
        >
          DLQ から1件再処理
        </button>
      </div>
      <Result value={result} />
    </Frame>
  );
}

const flags: Record<string, string> = {
  sqs_send_failure: "SQS SendMessage 失敗",
  paused: "Worker 一時停止",
  publish_failure: "イベント送信失敗",
  delay: "引当を3秒遅延",
  processing_failure: "受信後に失敗",
  visibility_overrun: "処理が可視性期間を超過",
  duplicate: "同じメッセージを2回処理",
  reject_billing: "請求を業務上の確定失敗にする",
  s3_failure: "S3 保存失敗",
  projection_paused: "CQRS 投影停止",
};
export function FaultLab() {
  const [settings, setSettings] = useState<Switches>({});
  const { result, busy, act } = useAction();
  const reload = async () => {
    setSettings(await api<Switches>("/api/lab/switches"));
    return null;
  };
  useEffect(() => {
    void act(reload);
  }, []);
  return (
    <>
      <Frame title="障害・Worker 制御">
        <button onClick={() => act(reload)}>状態を取得</button>
        <Result value={result} />
        {Object.entries(settings).map(([service, opts]) => (
          <fieldset key={service}>
            <legend>{service}</legend>
            {opts
              ? Object.entries(opts)
                  .sort()
                  .map(([k, v]) => (
                    <label className="toggle" key={k}>
                      <input
                        type="checkbox"
                        checked={v}
                        disabled={busy}
                        onChange={() =>
                          act(async () => {
                            await api(
                              "/api/lab/switches/" + service,
                              json("PUT", { name: k, enabled: !v }),
                            );
                            return reload();
                          })
                        }
                      />
                      {flags[k] || k}
                    </label>
                  ))
              : "応答なし"}
          </fieldset>
        ))}
      </Frame>
      <Frame title="コンテナの停止・復旧">
        <code>docker compose stop inventory-service</code>
        <p>
          同期先を復旧するには{" "}
          <code>docker compose start inventory-service</code> を実行します。DB
          接続エラーは対象を postgres に変更します。
        </p>
      </Frame>
    </>
  );
}
export function ProtocolLab() {
  const [id, setId] = useState(""),
    [query, setQuery] = useState(
      "{ orders { id status product(batched: true) { sku stock } } }",
    ),
    [proto, setProto] = useState("比較"),
    [payload, setPayload] = useState('["LAB-KEY"]');
  const { result, busy, act } = useAction();
  const ws = useNotifications();
  async function run() {
    if (proto === "比較")
      return api("/api/lab/compare/" + encodeURIComponent(id));
    const [path, options]: [string, RequestInit] =
      proto === "GraphQL"
        ? ["/graphql", json("POST", { query })]
        : proto === "REST"
          ? ["/api/orders/" + encodeURIComponent(id), {}]
          : proto === "Server Streaming"
            ? ["/api/lab/streams/watch/" + encodeURIComponent(id), {}]
            : [
                "/api/lab/streams/" +
                  (proto === "Client Streaming" ? "import" : "session"),
                json("POST", JSON.parse(payload)),
              ];
    const start = performance.now();
    const r = await fetch(path, options);
    const body = await r.text();
    return {
      request: { path, method: options.method || "GET", body: options.body },
      status: r.status,
      elapsed_ms: Math.round((performance.now() - start) * 100) / 100,
      response_bytes: new TextEncoder().encode(body).length,
      rpc_counts: r.headers.get("X-RPC-Counts"),
      response: body,
    };
  }
  return (
    <>
      <Frame title="通信を実行">
        <div className="actions">
          <label>
            方式
            <select
              value={proto}
              onChange={(e) => {
                setProto(e.target.value);
                setPayload(
                  e.target.value === "Client Streaming"
                    ? '[{"sku":"LAB-KEY","stock":12}]'
                    : '["LAB-KEY"]',
                );
              }}
            >
              {[
                "比較",
                "REST",
                "GraphQL",
                "Server Streaming",
                "Client Streaming",
                "Bidirectional Streaming",
              ].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          {["REST", "比較", "Server Streaming"].includes(proto) && (
            <label>
              注文 ID
              <input value={id} onChange={(e) => setId(e.target.value)} />
            </label>
          )}
        </div>
        {proto === "GraphQL" && (
          <label>
            Query / Mutation
            <textarea
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        )}
        {["Client Streaming", "Bidirectional Streaming"].includes(proto) && (
          <label>
            送信する配列
            <textarea
              value={payload}
              onChange={(e) => setPayload(e.target.value)}
            />
          </label>
        )}
        <button disabled={busy} onClick={() => act(run)}>
          実行
        </button>
        <p className="muted">
          比較のサイズはアプリケーション本文のバイト数です。HTTP ヘッダーや
          HTTP/2 フレームは含みません。
        </p>
        <Result value={result} />
      </Frame>
      <Frame title="WebSocket">
        <div className="actions">
          <span>{ws.status}</span>
          <button onClick={ws.ping}>ping を送る</button>
          <button onClick={ws.reconnect}>切断して再接続</button>
          <span>{ws.pong && "pong · " + ws.pong}</span>
        </div>
        <Table
          columns={[
            ["sequence", "連番"],
            ["event_type", "イベント"],
            ["order_id", "対象 ID"],
          ]}
          rows={ws.events}
        />
      </Frame>
    </>
  );
}
