import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { buildScenario, scenarios, type Scenario } from "./scenarios";
import type { Change, Row, Saga, Step } from "./scenarioSteps";
import { ComparisonMap } from "./ComparisonMap";
import { ScenarioMap } from "./ScenarioMap";
import { focusedOperation, useDeliveryMotion, visibleWrites } from "./scenarioMotion";
import "./scenario.css";

function rowValue(table: string, row: Row) {
  if (table.endsWith(".outbox")) return row.sent_at && row.sent_at !== "NULL" ? "送信済み"
    : row.attempt ? "再送待ち" : row["body.event_type"];
  switch (table) {
    case "catalog.products": return row.stock + " 点";
    case "catalog.reservations": return row.released ? "解除済み" : row.consumed ? "消費済み" : "引当中";
    case "files.file_events": return String(row.key).split("/").pop();
    case "notifications.notices": return "#" + row.sequence + " " + row.event_type;
    case "orders.projection_inbox": return "受信 v" + row["data.version"];
    case "billing.invoices": return row.status;
    default: return row.status + " v" + row.version;
  }
}

function LiveChanges({ changes, pending }: { changes: Change[]; pending: boolean }) {
  return <div className="live-changes">
    <b>DB の変化</b>
    {changes.map(({ table, before, after }, i) => (
      <div key={i}>
        <code>{table}</code>
        <span>{before && <>{rowValue(table, before)} → </>}<strong>{rowValue(table, after)}</strong></span>
      </div>
    ))}
    {pending && <small>残りの更新は処理後に表示します</small>}
    {!pending && !changes.length && <small>この場面での書き込みはありません</small>}
  </div>;
}

function DatabaseChanges({ step }: { step: Step }) {
  return (
    <div className="changes">
      {[...step.changes, ...step.origin?.changes ?? []].map(({ table, pk, before, after }, index) => (
        <article key={table + after[pk] + (before ? "-update" : "")}>
          <h3><small>{index >= step.changes.length && step.origin?.rpc + " で確定 · "}{before ? "UPDATE" : "INSERT"}</small>{table}</h3>
          <dl>
            {Object.entries(after).map(([field, value]) => {
              const changed = before && before[field] !== value;
              return <div key={field}>
                <dt>{field}{field === pk ? " · PK" : field === "event_id" || (field === "id" && table.endsWith("outbox")) ? " · UNIQUE" : ""}</dt>
                <dd className={value === step.eventId ? "same-event" : table === "billing.invoices" && field === "event_id" ? "input-id" : ""}>
                  {changed && <><del>{String(before[field])}</del> → </>}
                  <b className={!before || changed ? "written" : ""}>{value === "" ? '""' : String(value)}</b>
                </dd>
              </div>;
            })}
          </dl>
        </article>
      ))}
      {!step.changes.length && !step.origin && <p>この場面での書き込みはありません。</p>}
    </div>
  );
}

export function ScenarioPlayer() {
  const player = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    function close(event: KeyboardEvent) {
      if (event.key === "Escape") setExpanded(false);
    }
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [expanded]);
  const timeline = useRef<HTMLDivElement>(null);
  const [inspect, setInspect] = useState(false);
  const [seconds, setSeconds] = useState(7);
  const [scenario, setScenario] = useState<Scenario>("failed");
  const [saga, setSaga] = useState<Saga>("orchestration");
  const [position, setPosition] = useState(0);
  const [mode, setMode] = useState<"manual" | "playing" | "paused">("manual");
  const playing = mode === "playing";
  const [run, replay] = useState(0);
  const [pinned, setPinned] = useState<number | null>(null);
  const steps = useMemo(() => buildScenario(scenario, saga), [scenario, saga]);
  const query = scenario === "graphql" || scenario === "nplus";
  const step = steps[position];
  const last = position === steps.length - 1;
  const via = step.route[1];
  useLayoutEffect(() => {
    const animation = clock.current?.getAnimations()[0];
    if (animation) animation.playbackRate = 7 / seconds;
  }, [run, seconds]);
  const motion = useDeliveryMotion(clock, run, mode, via);
  const focus = pinned === null ? focusedOperation(step, motion.stage) : step.operations[pinned];
  const changes = visibleWrites(step, motion.stage);

  useLayoutEffect(() => {
    const list = timeline.current;
    const current = list?.querySelector<HTMLButtonElement>("[aria-current]");
    if (list && current) {
      list.scrollLeft = current.offsetLeft - (list.clientWidth - current.offsetWidth) / 2;
    }
  }, [position, scenario, saga]);

  function focusScene() {
    if (expanded) player.current?.scrollTo(0, 0);
    else player.current?.scrollIntoView({ block: "start" });
  }
  function chooseOperation(index: number) {
    if (playing) setMode("paused");
    setPinned(pinned === index ? null : index);
    focusScene();
  }
  function changeSaga(next: Saga) {
    // 両方式の分岐点は同期の Release と非同期の補償待ちに対応する。
    const path = buildScenario(scenario, next);
    const matched = path[position]?.name === step.name ? position : path.findIndex(s => s.name === step.name);
    setSaga(next);
    jump(matched >= 0 ? matched : position);
  }
  function compareQuery() {
    const next = scenario === "graphql" ? "nplus" : "graphql";
    const path = buildScenario(next, saga);
    setScenario(next);
    jump(path.findIndex(s => s.name === step.name));
    focusScene();
  }
  function jump(index: number, auto = false) {
    setPinned(null);
    setPosition(index);
    setMode(auto ? "playing" : "manual");
    replay(n => n + 1);
  }

  return (
    <section className="panel scenario">
      <h2 className="visually-hidden">注文の処理を追う</h2>
      <div className="flow-controls">
        <label>シナリオ
          <select value={scenario} onChange={e => { setScenario(e.target.value as Scenario); jump(0); }}>
            {Object.entries(scenarios).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        {!step.comparison && !query && scenario !== "mutation" && <label>サーガタイプ
          <select value={saga} onChange={e => { changeSaga(e.target.value as Saga); }}>
            <option value="orchestration">Orchestration · Order が指示</option>
            <option value="choreography">Choreography · イベントで連携</option>
          </select>
        </label>}
        {scenario !== "success" && <button onClick={() => { setScenario("success"); jump(0); focusScene(); }}>正常系を見る</button>}
        <small>サンプル再生 · 全 {Object.keys(scenarios).length} 件</small>
      </div>
      <div className={expanded ? "player-body expanded" : "player-body"} ref={player}>
        <div className="playbar">
          <div className="step-title" aria-live="polite">
            <small>{position + 1} / {steps.length}　{scenarios[scenario]} {scenario === "failed" && saga}</small>
            <strong>{step.title} <code>{step.name}</code></strong>
          </div>
          <div className="transport">
            <button disabled={!position} onClick={() => { jump(position - 1); focusScene(); }}>← 前へ</button>
            <button onClick={() => {
              if (!playing) focusScene();
              if (playing) setMode("paused");
              else if (mode === "paused") { setPinned(null); setMode("playing"); }
              else jump(last ? 0 : position, true);
            }}>{playing ? "一時停止" : mode === "paused" ? "▶ 連続再生を再開" : last ? "最初から再生" : "▶ 連続再生"}</button>
            <button disabled={last} onClick={() => { jump(position + 1); focusScene(); }}>次へ →</button>
            <select aria-label="再生速度" value={seconds} onChange={e => setSeconds(Number(e.target.value))}>
              <option value={14}>0.5×</option><option value={7}>1×</option><option value={3.5}>2×</option>
            </select>
            <button aria-pressed={expanded} onClick={() => {
              if (!expanded) focusScene();
              setExpanded(!expanded);
            }}>
              {expanded ? "縮小" : "拡大"}
            </button>
          </div>
          <div className="step-meter" aria-hidden="true">
            <div className="total-progress" style={{ width: (position / steps.length) * 100 + "%" }} />
            <div className="scene-time" ref={clock} key={run}
              style={{ width: 100 / steps.length + "%", animationPlayState: playing ? "running" : "paused" }}
            onAnimationEnd={() => {
              if (last) setMode("manual");
              else jump(position + 1, true);
            }} /></div>
        </div>
        <div className={"scene " + mode} data-topic={step.topic}>
          <p className="narration"><b>{step.topic}</b>{step.note}</p>
          <div className="stage-layout">
            {step.comparison ? <ComparisonMap step={step} previous={steps[position - 1]} run={run}
              motion={motion} focus={focus} onChoose={chooseOperation} /> :
            <ScenarioMap history={steps.slice(0, position + 1)} scenario={scenario} run={run} motion={motion}
              focus={focus} pinned={pinned !== null} onChoose={chooseOperation} />}
            <div className="step-detail">
              <div className="message-summary">
                <b>{step.comparison && via === "SQS"
                  ? step.route[0] + " → " + step.operations.slice(1).map(op => op.service).join(" / ")
                  : via === "SQS" ? "SQS · billing → Billing" : step.route.join(" → ")}{(via === "S3" || via === "SNS") && " → SQS"}</b>
                <code>{step.summary}</code>
                {step.reply && <span data-active={motion.stage === "reply"}>↩ {step.reply}</span>}
              </div>
              <div className="operation-list">
                <div><b>処理を追う</b><small>関数やキューを選ぶと強調</small></div>
                {step.operations.map((op, i) => <button key={i} aria-pressed={focus === op}
                  onClick={() => chooseOperation(i)}>
                  <span>{op.queue && <>{op.queue} → </>}<b>{op.service}</b></span>
                  <code>{op.fn}</code>
                  <span>{op.action}</span>
                </button>)}
              </div>
              <LiveChanges changes={changes} pending={changes.length < step.changes.length} />
            </div>
          </div>
          {step.comparison && <div className="compare">
            <span>サンプル再生 · 実際の注文や配送は発生しません</span>
            <a href="#compare" className="page-link">分散処理の比較で実験する →</a>
          </div>}
          {query && <div className="compare">
            <span>3 注文・2 SKU　{scenario === "graphql" ? "一括取得で RPC 2 回" : "個別取得で RPC 4 回"}</span>
            <button onClick={compareQuery}>{scenario === "graphql" ? "N+1" : "DataLoader"} で比較</button>
          </div>}
          {scenario === "failed" && <div className="compare">
            <span>{saga === "orchestration" ? "Order → Release → Inventory" : "Inventory → inventory.released → Order"}</span>
            <button onClick={() => changeSaga(saga === "orchestration" ? "choreography" : "orchestration")}>
              {saga === "orchestration" ? "Choreography" : "Orchestration"} で比較
            </button>
          </div>}
          <div className="timeline" ref={timeline} aria-label="処理の順番">
            {steps.map((s, i) => <button key={i} aria-current={i === position ? "step" : undefined}
              onClick={() => { jump(i); focusScene(); }}>
              <span>{i + 1}　{s.title}</span><small>· {s.name}</small>
            </button>)}
          </div>
          {step.eventId && <p className="message-id">event_id　<code className="same-event">{step.eventId}</code></p>}
          {step.inputId && <p className="input-id">受信した order.created の ID　<code>{step.inputId}</code></p>}
          <div className="data-header">
            <h2>DB の変更詳細 <small>{changes.length} 件{step.origin && " ＋ 発行元の確定済み " + step.origin.changes.length + " 件"}</small></h2>
            <button aria-expanded={inspect} aria-controls="message-body" onClick={() => {
              if (playing) setMode("paused");
              setInspect(!inspect);
            }}>{inspect ? "JSON を閉じる" : "JSON と照合"}</button>
          </div>
          <div className={inspect ? "inspection split" : "inspection"}>
            <div id="message-body" hidden={!inspect}>
              <h3>{step.comparison && via === "内部処理" ? "遮断時の結果" : via === "HTTP" ? "HTTP 応答"
                : via === "GraphQL" ? "GraphQL " + (step.route[0] === "ブラウザ" ? "リクエスト" : "レスポンス")
                : via === "gRPC" ? "gRPC リクエスト" : via === "S3" ? "S3 通知"
                : via === "内部処理" ? "送信予定の内容" : via + " メッセージ"}</h3>
              <pre>{JSON.stringify(step.message, null, 2)}</pre>
            </div>
            {changes.length === 0 && step.changes.length > 0 && !step.origin
              ? <p>受信後に DB の変更を表示します。</p>
              : <DatabaseChanges key={run} step={{ ...step, changes }} />}
          </div>
          <p className="muted">主要な列のみ表示しています。PK は主キー、UNIQUE は一意制約です。</p>
        </div>
      </div>
      <p className="muted">学習用の再生です。RPC は応答内容を先に示し、関連する DB の変更を次のイベントにまとめる場合があります。各サービスの確定は独立し、受信順は前後します。</p>
      <details>
        <summary>注文 ID とイベント ID の読み方</summary>
        <p>注文 ID は orders.id と各サービスの order_id、イベントの aggregate_id で照合します。outbox.id と通知の event_id は同じイベントを指します。</p>
      </details>
    </section>
  );
}
