import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import type { Step } from "./scenarioSteps";

type Transport = Step["route"][1];
type Stage = "send" | "process" | "reply" | "broker" | "deliver" | "queued" | "consume" | "done";
type Segment = [Stage, number];

// 区間の終端を 1 ステップに対する割合で指定。SQS の着信と Worker の受信を分ける。
const delivery: Segment[] = [
  ["send", .27], ["broker", .36], ["deliver", .54], ["queued", .63], ["consume", .80], ["done", 1],
];
const sequences: Record<Transport, Segment[]> = {
  SNS: delivery,
  S3: delivery,
  SQS: [["queued", .25], ["consume", .65], ["done", 1]],
  gRPC: [["send", .4], ["process", .58], ["reply", 1]],
  HTTP: [["send", .65], ["done", 1]],
  GraphQL: [["send", .55], ["done", 1]],
  内部処理: [["process", .55], ["done", 1]],
};

export const stageLabels: Record<Stage, string> = {
  send: "送信中", process: "処理中", reply: "応答を返送", broker: "受付",
  deliver: "SQS に配送", queued: "受信待ち", consume: "Worker が受信", done: "処理結果",
};

// 進捗バーと同じ時計を参照して、封筒・フォーカス・DB 更新の再生位置を揃える。
export function useDeliveryMotion(clock: RefObject<HTMLDivElement | null>, run: number,
  mode: "manual" | "playing" | "paused", via: Transport) {
  const board = useRef<HTMLDivElement>(null);
  const sequence = sequences[via];
  const [phase, setPhase] = useState<{ run: number; stage: Stage }>({ run: -1, stage: "done" });
  useLayoutEffect(() => {
    const root = board.current;
    const effect = clock.current?.getAnimations()[0]?.effect;
    if (!root || !effect || mode !== "playing") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const paths = Array.from(root.querySelectorAll<SVGPathElement>("[data-flight]")).map(path => ({
      path, length: path.getTotalLength(),
      packet: root.querySelector<HTMLElement>(`[data-envelope="${path.id}"]`)!,
    }));
    let frame = 0;
    let previous: Stage | undefined;
    function draw() {
      const t = effect!.getComputedTiming().progress ?? 0;
      const index = sequence.findIndex(([, end]) => t <= end);
      const [stage, end] = sequence[index];
      const start = index ? sequence[index - 1][1] : 0;
      if (stage !== previous) {
        setPhase({ run, stage });
        previous = stage;
      }
      if (!reduced.matches) {
        const reply = stage === "reply";
        // 待機中は封筒をキューの端に留め、Worker が受信するときにそこから動かす。
        const waiting = stage === "queued";
        const progress = waiting ? 0 : (t - start) / (end - start);
        for (const { path, length, packet } of paths) {
          packet.hidden = path.dataset.flight !== (reply ? "send" : waiting ? "consume" : stage);
          if (packet.hidden) continue;
          const point = path.getPointAtLength(length * (reply ? 1 - progress : progress));
          packet.style.left = point.x / 10 + "%";
          packet.style.top = point.y / 6 + "%";
          packet.dataset.reply = String(reply);
          packet.style.opacity = String(Math.min(1, waiting || stage === "consume" ? 1 : progress * 9, (1 - progress) * 9));
        }
      }
      frame = requestAnimationFrame(draw);
    }
    draw();
    return () => cancelAnimationFrame(frame);
  }, [clock, mode, sequence, run]);
  return { board, mode, stage: mode === "manual" ? "done" : phase.run === run ? phase.stage : sequence[0][0] };
}

export function visibleWrites(step: Step, stage: Stage) {
  const [source, via] = step.route;
  if (stage === "done" || (via === "gRPC" && stage !== "send")) return step.changes;
  if (via !== "SNS") return [];
  const sender = source === "Order" ? "orders" : source === "Inventory" ? "catalog" : "billing";
  // 同じ Order DB でも原本は送信側、読取モデルと手動反映用の受信記録は購読側。
  return step.changes.filter(c => c.table.startsWith(sender + ".")
    && !["orders.order_view", "orders.projection_inbox"].includes(c.table));
}

export function focusedOperation(step: Step, stage: Stage) {
  if (stage === "send" || stage === "broker" || stage === "reply") return step.operations[0];
  const receiver = step.operations.find(op => op.queue && op.queue === step.focus);
  return receiver ?? step.operations.find(op => op.service === step.focus) ?? step.operations[1] ?? step.operations[0];
}
