import { FormEvent, ReactNode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
import { SystemFlow } from "./SystemFlow";
import { Comparisons } from "./Comparisons";
import { ArchitectureLab } from "./architecture";
import {
  Operations,
  FileLab,
  ProtocolLab,
  QueueLab,
  FaultLab,
} from "./laboratory";

type Product = { sku: string; name: string; stock: number };
type Queue = { name: string; available: number; in_flight: number };
type Resources = {
  buckets: string[];
  topics: string[];
  queues: Queue[];
  http: { success: number; errors: number; average_ms: number };
};
type Health = { status: string; checks: Record<string, string> };
type Page =
  | "overview"
  | "flow"
  | "catalog"
  | "aws"
  | "operations"
  | "architecture"
  | "files"
  | "protocols"
  | "compare"
  | "faults";
const pages: Record<Page, string> = {
  overview: "稼働状況",
  flow: "システム全体図",
  architecture: "設計パターン演習",
  catalog: "商品台帳",
  operations: "注文・請求・通知",
  aws: "AWS リソース",
  files: "ファイル管理",
  protocols: "通信検証",
  faults: "障害検証",
  compare: "分散処理の比較",
};

const studyGuide: Record<Page, { related: Page; prompt: string }> = {
  flow: { related: "aws", prompt: "配送図と実際の購読条件・キューの本文を見比べましょう。" },
  overview: { related: "aws", prompt: "受信可能なメッセージは、どのキューに残っていますか？" },
  architecture: { related: "operations", prompt: "演習注文の ID を使って、請求と通知の記録を照合してみましょう。" },
  catalog: { related: "operations", prompt: "同じ SKU の注文前後で、在庫数がいくつ変わるか確認しましょう。" },
  operations: { related: "files", prompt: "請求が完了した注文の PDF と CSV を探してみましょう。" },
  aws: { related: "architecture", prompt: "SNS の購読先を構成図と見比べて、各キューを読む Worker を探しましょう。" },
  files: { related: "aws", prompt: "アップロード先のバケット名を S3 の一覧で確認しましょう。" },
  protocols: { related: "operations", prompt: "同じ注文 ID を指定して、通信の応答と注文一覧の状態を比較しましょう。" },
  faults: { related: "aws", prompt: "Worker の停止中と再開後で、キューの件数を更新して比べましょう。" },
  compare: { related: "operations", prompt: "実験用の注文 ID を使い、請求や通知が何件残ったか確認しましょう。" },
};

function currentPage(): Page {
  const key = window.location.hash.slice(1);
  return Object.hasOwn(pages, key) ? (key as Page) : "overview";
}

async function read<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch("/api/" + path, options);
  if (
    !response.ok &&
    !(
      path === "health/ready" &&
      response.status === 503 &&
      response.headers.get("content-type")?.includes("application/json")
    )
  ) {
    const message = await response.text();
    throw new Error(`HTTP ${response.status}  ${message.slice(0, 450)}`);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <div className="panelhead">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}
function Status({ value }: { value?: string }) {
  const ok = value === "up";
  return (
    <span className={"status " + (ok ? "up" : value ? "down" : "")}>
      <i />
      {ok ? "稼働中" : value ? "応答異常" : "未取得"}
    </span>
  );
}
function Topology({ health }: { health?: Health }) {
  return (
    <Panel title="サービス接続図" action={<a className="page-link" href="#flow">配送アニメーション →</a>}>
      <div className="map">
        <div className="mapnode">
          <b>React</b>
          <small>Frontend</small>
        </div>
        <div className="wire">
          <small>HTTP</small>
        </div>
        <div className="mapnode gateway">
          <b>FastAPI</b>
          <small>API Gateway</small>
        </div>
        <div className="fork">
          <i />
          <i />
        </div>
        <div className="targets">
          <div className="mapnode">
            <b>業務サービス × 5</b>
            <small>gRPC → 各 DB</small>
          </div>
          <div className="mapnode">
            <b>LocalStack</b>
            <small>HTTP · 4566</small>
          </div>
        </div>
      </div>
      <div className="checkgrid">
        {[
          ["inventory", "Inventory"],
          ["order", "Order"],
          ["billing", "Billing"],
          ["file", "File"],
          ["notification", "Notification"],
          ["s3", "Amazon S3"],
          ["sqs", "Amazon SQS"],
          ["sns", "Amazon SNS"],
        ].map(([key, label]) => (
          <div key={key}>
            <strong>{label}</strong>
            <Status value={health?.checks?.[key]} />
          </div>
        ))}
      </div>
    </Panel>
  );
}
function QueueTable({ queues }: { queues?: Queue[] }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>キュー名</th>
            <th>種別</th>
            <th>受信可能</th>
            <th>処理中</th>
          </tr>
        </thead>
        <tbody>
          {queues?.map((q) => (
            <tr key={q.name}>
              <td className="mono">{q.name}</td>
              <td>
                {q.name.includes("-dlq")
                  ? "DLQ"
                  : q.name.endsWith(".fifo")
                    ? "FIFO"
                    : "Standard"}
              </td>
              <td>{q.available}</td>
              <td>{q.in_flight}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!queues?.length && (
        <p className="muted">
          {queues ? "キューはありません" : "キュー情報を取得できていません"}
        </p>
      )}
    </div>
  );
}

function ResourceExplorer({ queues }: { queues: Queue[] }) {
  const [name, setName] = useState("");
  const [messages, setMessages] = useState<unknown>(null);
  const [subscriptions, setSubscriptions] = useState<{ endpoint: string; filter: { event_type?: string[] } }[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    read<{ endpoint: string; filter: { event_type?: string[] } }[]>("resources/subscriptions")
      .then(setSubscriptions)
      .catch((e) => setError(String(e)));
  }, []);

  async function inspect(queue: string) {
    setName(queue);
    setMessages(null);
    setError("");
    setBusy(true);
    try {
      setMessages(await read("lab/queues/" + encodeURIComponent(queue) + "/peek"));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Panel title="SNS · dsl-events の購読先">
        <div className="scroll"><table><thead><tr><th>キュー</th><th>受け取るイベント</th></tr></thead>
          <tbody>{subscriptions.map((s) => <tr key={s.endpoint}>
            <td>{s.endpoint.split(":").pop()}</td><td>{s.filter.event_type?.join("、") || "すべて"}</td>
          </tr>)}</tbody></table></div>
      </Panel>
      <Panel title="SQS のメッセージ">
        <p>キューを選ぶと、待機中・処理中・遅延中のメッセージを LocalStack から非破壊で照会します。</p>
        <div className="actions"><label>キュー <select value={name} onChange={(e) => { if (e.target.value) void inspect(e.target.value); }}>
          <option value="">選択してください</option>
          {queues.map((q) => <option key={q.name} value={q.name}>{q.name} · 待機 {q.available} / 処理中 {q.in_flight}</option>)}
        </select></label><button disabled={!name || busy} onClick={() => void inspect(name)}>本文を更新</button></div>
        {busy && <p>取得中…</p>}
        {error && <p role="alert">{error}</p>}
        {messages !== null && <pre className="result">{JSON.stringify(messages, null, 2)}</pre>}
      </Panel>
      <Panel title="処理済みイベントの履歴">
        <p>注文を選ぶと、Order の送信記録と Notification の受信記録をイベント ID で照合できます。</p>
        <a className="page-link" href="#architecture">注文の追跡を開く</a>
        <p>処理済みメッセージは SQS から削除されます。履歴は各サービスに記録された範囲で確認できます。</p>
      </Panel>
    </>
  );
}
function Catalog() {
  const [items, setItems] = useState<Product[]>([]);
  const [draft, setDraft] = useState<Product>({ sku: "", name: "", stock: 0 });
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function reload() {
    setItems(await read<Product[]>("products"));
  }
  useEffect(() => {
    reload().catch((e) => setMessage(String(e)));
  }, []);
  function clear() {
    setEditing(false);
    setDraft({ sku: "", name: "", stock: 0 });
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const path = editing ? "products/" + draft.sku : "products";
      const body = editing ? { name: draft.name, stock: draft.stock } : draft;
      await read<Product>(path, {
        method: editing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setMessage(draft.sku + " を保存しました");
      clear();
      await reload();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  }
  async function remove(sku: string) {
    if (!window.confirm(sku + " を削除しますか？")) return;
    setBusy(true);
    try {
      await read("products/" + sku, { method: "DELETE" });
      if (draft.sku === sku) clear();
      setMessage(sku + " を削除しました");
      await reload();
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Panel title={editing ? "商品を編集" : "商品を登録"}>
        <form onSubmit={save}>
          <label>
            SKU
            <input
              value={draft.sku}
              disabled={editing}
              placeholder="LAB-001"
              required
              maxLength={32}
              pattern="[A-Z0-9][A-Z0-9_\-]{0,31}"
              onChange={(e) =>
                setDraft({ ...draft, sku: e.target.value.toUpperCase() })
              }
            />
          </label>
          <label>
            商品名
            <input
              value={draft.name}
              required
              maxLength={100}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <label>
            在庫数
            <input
              type="number"
              value={draft.stock}
              min={0}
              max={2147483647}
              required
              onChange={(e) =>
                setDraft({ ...draft, stock: Number(e.target.value) })
              }
            />
          </label>
          <button className="primary" disabled={busy}>
            保存
          </button>
          {editing && (
            <button type="button" onClick={clear}>
              取消
            </button>
          )}
        </form>
        <output>{message}</output>
      </Panel>
      <Panel title="登録商品">
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>商品名</th>
                <th>在庫数</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.sku}>
                  <td className="mono">{p.sku}</td>
                  <td>{p.name}</td>
                  <td>{p.stock}</td>
                  <td>
                    <button
                      disabled={busy}
                      onClick={() => {
                        setDraft(p);
                        setEditing(true);
                        setMessage("");
                      }}
                    >
                      編集
                    </button>{" "}
                    <button disabled={busy} onClick={() => remove(p.sku)}>
                      削除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!items.length && <p className="muted">表示する商品がありません。</p>}
        </div>
      </Panel>
    </>
  );
}
function App() {
  const [page, setPage] = useState<Page>(currentPage);
  const { related, prompt } = studyGuide[page];
  useEffect(() => {
    const navigate = () => setPage(currentPage());
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);
  useEffect(() => {
    document.title = pages[page] + " | Distributed Systems Lab";
    window.scrollTo(0, 0);
    document.querySelector("nav [aria-current]")?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [page]);
  const [health, setHealth] = useState<Health>();
  const [resources, setResources] = useState<Resources>();
  const [error, setError] = useState("");
  const [updated, setUpdated] = useState("");
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    setLoading(true);
    const [h, r] = await Promise.allSettled([
      read<Health>("health/ready"),
      read<Resources>("resources"),
    ]);
    setHealth(h.status === "fulfilled" ? h.value : undefined);
    setResources(r.status === "fulfilled" ? r.value : undefined);
    setError(
      [h, r]
        .flatMap((v) => (v.status === "rejected" ? [String(v.reason)] : []))
        .join(" / "),
    );
    setUpdated(new Date().toLocaleTimeString("ja-JP"));
    setLoading(false);
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const queues = resources?.queues;
  const total = (field: "available" | "in_flight", dead: boolean) =>
    queues
      ?.filter((q) => q.name.includes("-dlq") === dead)
      .reduce((count, q) => count + q[field], 0) ?? "—";
  return (
    <div className="layout">
      <aside>
        <div className="brand">
          <span className="mark" aria-hidden="true">
            ⌘
          </span>
          Distributed{" "}
          <br />
          Systems Lab
        </div>
        <nav aria-label="学習メニュー">
          {(Object.keys(pages) as Page[]).map((p, i) => (
            <a
              key={p}
              aria-current={page === p ? "page" : undefined}
              href={`#${p}`}
            >
              <span aria-hidden="true">
                {["▦", "⌘", "⇢", "▤", "▥", "▧", "◇", "⇄", "⚙", "⇆"][i]}
              </span>
              {pages[p]}
            </a>
          ))}
        </nav>
        <a className="docs" href="/docs" target="_blank" rel="noreferrer">
          Swagger UI ↗
        </a>
      </aside>
      <main className={page === "flow" ? "wide-flow" : undefined}>
        <header>
          <div>
            <div className="phase">ローカル分散システム</div>
            <h1>{pages[page]}</h1>
          </div>
          {page !== "architecture" && page !== "flow" && (
            <button disabled={loading} onClick={refresh}>
              {loading ? "取得中…" : "↻ 状態を更新"}
            </button>
          )}
        </header>
        <div className="study-guide">
          <strong>観察のヒント</strong>
          <p>{prompt}</p>
          <a href={`#${related}`} target="_blank" rel="noopener">
            {pages[related]}<span aria-hidden="true"> ↗</span>
            <span className="visually-hidden">を新しいタブで開く</span>
          </a>
        </div>
        {page !== "flow" && error && <p role="alert">{error}</p>}
        {page === "flow" && <SystemFlow />}
        {page === "overview" && (
          <>
            <div className="metrics">
              {[
                [
                  health
                    ? Object.values(health.checks).filter((x) => x === "up")
                        .length +
                      " / " +
                      Object.keys(health.checks).length
                    : "—",
                  "正常な依存先",
                ],
                [total("available", false), "受信可能メッセージ"],
                [total("in_flight", false), "処理中メッセージ"],
                [total("available", true), "DLQ メッセージ"],
                [resources?.http.success ?? "—", "HTTP 成功"],
                [resources?.http.errors ?? "—", "HTTP エラー"],
                [resources?.http.average_ms ?? "—", "HTTP 平均時間 (ms)"],
              ].map(([v, k]) => (
                <div key={k}>
                  <small>{k}</small>
                  <strong>{v}</strong>
                </div>
              ))}
            </div>
            <Topology health={health} />
            <Panel
              title="SQS キュー"
              action={
                <a className="page-link" href="#aws">リソース一覧 →</a>
              }
            >
              <QueueTable
                queues={queues?.filter((q) => !q.name.includes("-dlq"))}
              />
            </Panel>
          </>
        )}
        {page === "catalog" && <Catalog />}
        {page === "architecture" && <ArchitectureLab />}
        {page === "operations" && <Operations />}
        {page === "files" && <FileLab />}
        {page === "protocols" && <ProtocolLab />}
        {page === "faults" && <FaultLab />}
        {page === "compare" && <Comparisons />}
        {page === "aws" && (
          <>
            <div className="resourcegrid">
              {[
                ["S3 バケット", resources?.buckets],
                ["SNS トピック", resources?.topics],
              ].map(([title, names]) => (
                <Panel title={String(title)} key={String(title)}>
                  <p className="asset">
                    {Array.isArray(names)
                      ? names.join("、") || "0 件"
                      : "未取得"}
                  </p>
                </Panel>
              ))}
            </div>
            <ResourceExplorer queues={queues ?? []} />
            <Panel title="SQS キューと DLQ">
              <QueueTable queues={queues} />
            </Panel>
            <QueueLab names={queues?.map((q) => q.name) ?? []} />
          </>
        )}
        {page !== "catalog" && page !== "architecture" && page !== "flow" && (
          <footer>
            最終照会 <time>{updated || "—"}</time> · SQS 件数は近似値
          </footer>
        )}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
