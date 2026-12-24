import { stageLabels, type useDeliveryMotion } from "./scenarioMotion";
import type { Operation, Step } from "./scenarioSteps";

export function ComparisonMap({ step, previous, run, motion, focus, onChoose }: {
  step: Step; previous?: Step; run: number; motion: ReturnType<typeof useDeliveryMotion>;
  focus: Operation; onChoose: (index: number) => void;
}) {
  const { board, stage, mode } = motion;
  const [source, ...targets] = step.operations;
  const reply = stage === "reply";
  const arrived = stage === "done" || reply;
  const result = arrived ? step.comparison : previous?.comparison;
  const flight = step.route[1] === "SQS" ? "consume" : "send";
  const lanes = targets.map((op, i) => ({
    op, id: "trial-path-" + i, x: 1000 * (i + .5) / targets.length,
  }));
  const width = targets.length === 3 ? 31 : 46;
  return <div ref={board} className="network trial-map" data-stage={stage} aria-label="比較実験の通信と結果">
    <svg viewBox="0 0 1000 600" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <marker id="trial-arrow" viewBox="0 0 12 12" markerWidth="13" markerHeight="13"
          markerUnits="userSpaceOnUse" refX="11" refY="6" orient="auto-start-reverse">
          <path d="M0 0 L12 6 L0 12 Z" fill="var(--accent)" />
        </marker>
      </defs>
      {lanes.map(({ op, id, x }) => {
        const d = `M500 108 C500 170 ${x} 150 ${x} 216`;
        return <g key={id} data-moving={stage === flight || reply} data-selected={focus === op}>
          <path id={id} d={d} data-flight={flight} markerStart={reply ? "url(#trial-arrow)" : undefined}
            markerEnd={!reply ? "url(#trial-arrow)" : undefined} />
          <path d={d} className="trail" />
        </g>;
      })}
    </svg>
    <button className="trial-source" aria-pressed={focus === source} onClick={() => onChoose(0)}>
      <strong>{source.service}</strong><span>{source.action}</span>
    </button>
    {lanes.map(({ op, id, x }, i) => <button key={id} className="trial-target"
      style={{ left: x / 10 + "%", width: width + "%" }} aria-pressed={focus === op} onClick={() => onChoose(i + 1)}>
      <strong>{op.service}</strong><span>{arrived ? op.action : op.fn}</span>
    </button>)}
    {!targets.length && <div className="trial-block">×　Inventory への呼び出しなし</div>}
    {mode !== "manual" && lanes.map(({ id }) =>
      <div className="envelope" data-envelope={id} key={run + id} hidden aria-hidden="true">
        {lanes.length === 1 && <span>{reply ? step.reply : step.name}</span>}
      </div>)}
    <div className="trial-results">
      <b>{stageLabels[stage]} · {focus.fn}</b>
      {result?.results.map(([label, value, outcome]) => <div key={label}
        data-current={arrived && label === result.current}>
        <strong>{label}</strong><span>{value}</span><span>{outcome}</span>
      </div>)}
    </div>
  </div>;
}
