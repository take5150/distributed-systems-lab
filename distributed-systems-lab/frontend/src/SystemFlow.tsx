import { useLayoutEffect, useRef, useState } from "react";
import "./flow.css";

import { bucket, type Queue, consumers, examples, sample, successPath } from "./deliveries";
import { ScenarioPlayer } from "./ScenarioPlayer";

export function SystemFlow() {
  const [scenarioMode, setScenarioMode] = useState(true);
  const [index, select] = useState(0);
  const [run, replay] = useState(0);
  const [playing, setPlaying] = useState(
    () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const diagram = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (run > 0) diagram.current?.scrollIntoView({ block: "center" });
  }, [run]);
  function restart(target: number, explicit = false) {
    select(target);
    if (explicit) setPlaying(true);
    replay(n => n + 1);
  }
  const event = examples[index];
  const storage = event.kind.startsWith("s3:");
  return (
    <div className="flow">
      <div className="flow-modes">
        <button aria-pressed={scenarioMode} onClick={() => setScenarioMode(true)}>シナリオ別</button>
        <button aria-pressed={!scenarioMode} onClick={() => setScenarioMode(false)}>イベント別</button>
      </div>
      {scenarioMode ? <ScenarioPlayer /> : <>
      <section className="panel">
        <div className="panelhead"><h2>注文受付の同期処理</h2><a className="page-link" href="#architecture">実装を読む →</a></div>
        <div className="sync-path">
          <b>ブラウザー</b><span>HTTP</span><b>API Gateway</b>
          <span>gRPC · Create</span><b>Order</b><span>gRPC · Reserve</span><b>Inventory</b>
        </div>
        <p>在庫引当の応答を待って注文を受け付けます。各業務サービスは専用の PostgreSQL DB を持ちます。</p>
      </section>
      <section className="panel">
        <div className="panelhead"><h2>非同期配送</h2><small>標準構成 · サンプル再生</small></div>
        <div className="steps" aria-label="注文成功時の流れ">
          {successPath.map((kind, step) => {
            const target = examples.findIndex(v => v.kind === kind);
            return <button key={kind} aria-pressed={index === target}
              onClick={() => restart(target)}>
              {step + 1}　{examples[target].caption}
            </button>;
          })}
        </div>
        <p className="muted">注文成功時の処理を順に選べます。各キューへの到着順は前後します。</p>
        <div className="flow-controls">
          <label>イベント
            <select value={index} onChange={e => restart(Number(e.target.value))}>
              {examples.map((v, i) => <option value={i} key={v.kind}>{v.kind} · {v.caption}</option>)}
            </select>
          </label>

        </div>
        <div className="payload"><code>{event.kind}</code>
          <code>{JSON.stringify(event.data)}</code>
        </div>
        <div className="playback" ref={diagram}>
          <div className="playbar">
            <strong>{event.kind}</strong>
            <button onClick={() => restart(index, true)}>↻ 再生</button>
            <button onClick={() => setPlaying(!playing)}>{playing ? "一時停止" : "続ける"}</button>
          </div>
          <div className={playing ? "delivery" : "delivery paused"} key={run}>
          <div className="origin">
            <div><small>{storage ? "保存元" : "発行元"}</small><b>{event.source}</b></div>
            <span><i className="packet" aria-hidden="true" />{storage ? "PutObject" : "Publish"}</span>
            <div className="broker"><small>{storage ? "Amazon S3" : "Amazon SNS"}</small><b>{storage ? bucket : "dsl-events"}</b></div>
          </div>
          <div className="destinations">
            <svg className="fan" viewBox="0 0 100 600" preserveAspectRatio="none" aria-hidden="true">
              {(Object.keys(consumers) as Queue[]).map((queue, i) =>
                event.queues.includes(queue) && <path key={queue} vectorEffect="non-scaling-stroke"
                  d={`M0 365 H30 V${50 + 100 * i} H100`} />)}
            </svg>
            {(Object.keys(consumers) as Queue[]).map(queue => {
              const [service, action] = consumers[queue];
              const active = event.queues.includes(queue);
              return <div key={queue} className={active ? "route active" : "route"}>
                <i aria-hidden="true">{active && <span className="packet" />}</i>
                <div><small>SQS</small><b>{queue}</b></div>
                <i aria-hidden="true">{active && <span className="packet" />}</i>
                <div><b>{service}</b><small>{action}</small></div>
              </div>;
            })}
          </div>
        </div>
        </div>
        <p role="status">{storage ? "S3 が SNS を経由せず、オブジェクトごとに直接通知します。"
          : event.queues.length ? `SNS が event_type で振り分けます。配送先（${event.queues.length}件） · ${event.queues.join("、")}`
          : "購読条件に一致するキューがないため、SNS で配送が止まります。"}</p>
        {event.kind === "billing.failed" && <p>この例では Order が gRPC で Inventory に引当解除を依頼します。choreography では Inventory が自ら解除します。</p>}
        <p className="muted">受信失敗が続くと各キューの DLQ に退避します。演習用の lab.fifo は API から直接操作します。</p>
      </section>
      <section className="panel">
        <div className="panelhead"><h2>{storage ? "S3 通知の抜粋" : "SNS メッセージ本文"} · JSON 例</h2></div>
        <p>{storage ? "Records の中にバケット名・キー・版が入ります。" :
          "event_id は重複の判定、aggregate_id は注文や商品の照合に使います。購読先には同じ本文が届きます。"}</p>
        <pre>{JSON.stringify(sample(event, index), null, 2)}</pre>
      </section>
      </>}
    </div>
  );
}
