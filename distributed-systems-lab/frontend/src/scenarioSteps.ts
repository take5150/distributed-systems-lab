import { type Queue, consumers } from "./deliveries";

export type Saga = "orchestration" | "choreography";
export type Row = Record<string, string | number | boolean>;
export type Change = {
  table: string;
  pk: string;
  before?: Row;
  after: Row;
};
export type Operation = {
  service: string;
  fn: string;
  action: string;
  queue?: Queue;
};
export type Step = {
  name: string;
  title: string;
  comparison?: { results: [string, string, string][]; current: string };
  topic: "比較" | "注文" | "請求" | "Saga" | "CQRS" | "GraphQL" | "再試行" | "冪等性" | "Outbox";
  note: string;
  route: [string, "gRPC" | "GraphQL" | "HTTP", string] | [string, "SNS" | "S3" | "SQS" | "内部処理"];
  message: object;
  summary: string;
  reply?: string;
  changes: Change[];
  origin?: { rpc: string; changes: Change[] };
  operations: Operation[];
  focus?: string;
  eventId?: string;
  inputId?: string;
};

export function operation(service: string, fn: string, action: string): Operation {
  return { service, fn, action };
}

export function receiver(queue: Queue, fn: string, action: string): Operation {
  return { ...operation(consumers[queue][0], fn, action), queue };
}

export function rpc(name: string, title: string, topic: Step["topic"], note: string,
  caller: Operation, handler: Operation, message: object, summary: string, reply: string,
  changes: Change[] = []): Step {
  return {
    name, title, topic, note, route: [caller.service, "gRPC", handler.service],
    operations: [caller, handler], message, summary, reply, changes,
  };
}
