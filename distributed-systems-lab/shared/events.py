"""DB とメッセージ配送の境界。送信後クラッシュでは同じ event_id が再配信される。"""

import json
import threading
import time
from datetime import datetime, timezone
from uuid import uuid4

from infra.client import TOPIC, client
from shared import telemetry as tel
from shared.rpc import enabled
from shared.store import engine, sql


def event(kind: str, aggregate: str, data: dict) -> dict:
    headers = tel.carrier()
    return dict(
        schema_version=1,
        event_id=str(uuid4()),
        event_type=kind,
        aggregate_id=aggregate,
        occurred_at=datetime.now(timezone.utc).isoformat(),
        correlation_id=headers["x-correlation-id"],
        headers=headers,
        data=data,
    )


def validate_event(message: dict) -> None:
    if message.get("schema_version") != 1:
        raise ValueError("未対応のイベントスキーマ")
    for key in ("event_id", "event_type", "aggregate_id", "occurred_at", "correlation_id"):
        if not isinstance(message.get(key), str) or not message[key]:
            raise ValueError(f"イベントに {key} が必要です")
    if not isinstance(message.get("data"), dict) or not isinstance(message.get("headers"), dict):
        raise ValueError("イベントの data / headers が不正です")


def enqueue(db, message: dict) -> None:
    sql(
        db,
        "INSERT INTO outbox(id,body) VALUES(:id,CAST(:body AS jsonb))",
        id=message["event_id"],
        body=json.dumps(message),
    )


def publish(message: dict, retry_count: int = 0) -> None:
    with tel.observe(
        "SNS Publish",
        "publish",
        message["headers"],
        event_id=message["event_id"],
        retry_count=retry_count,
    ):
        if enabled("publish_failure"):
            raise RuntimeError("障害注入: Publish 失敗")
        client("sns").publish(
            TopicArn=f"arn:aws:sns:us-east-1:000000000000:{TOPIC}",
            Message=json.dumps(message | {"headers": tel.carrier()}),
            MessageAttributes={
                "event_type": {"DataType": "String", "StringValue": message["event_type"]}
            },
        )


def relay() -> None:
    with engine().begin() as db:
        row = (
            sql(
                db,
                """SELECT id,body,attempt FROM outbox WHERE sent_at IS NULL AND next_try<=now()
                       ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED""",
            )
            .mappings()
            .first()
        )
        if row is None:
            return
        try:
            publish(row["body"], row["attempt"])
        except Exception:
            sql(
                db,
                "UPDATE outbox SET attempt=attempt+1,next_try=now()+:delay*interval '1 second' WHERE id=:id",
                id=row["id"],
                delay=min(30, 2 ** min(row["attempt"], 5)),
            )
            return
        sql(db, "UPDATE outbox SET sent_at=now() WHERE id=:id", id=row["id"])


def background(name: str, work, interval=0.25):
    def run():
        while True:
            try:
                work()
            except Exception as exc:
                print(
                    json.dumps({"service": tel.SERVICE, "operation": name, "error": str(exc)}),
                    flush=True,
                )
                time.sleep(1)
            time.sleep(interval)

    threading.Thread(target=run, name=name, daemon=True).start()


def consume(queue: str, handle, pause="paused"):
    sqs = client("sqs")

    def receive():
        if enabled(pause):
            return
        url = sqs.get_queue_url(QueueName=queue)["QueueUrl"]
        messages = sqs.receive_message(
            QueueUrl=url, WaitTimeSeconds=1, AttributeNames=["ApproximateReceiveCount"]
        ).get("Messages", [])
        for msg in messages:
            attempt = int(msg["Attributes"]["ApproximateReceiveCount"])
            try:
                body = json.loads(msg["Body"])
                with tel.observe(
                    queue,
                    "worker",
                    body.get("headers", {}),
                    event_id=body.get("event_id", msg["MessageId"]),
                    retry_count=attempt - 1,
                ):
                    if enabled("processing_failure"):
                        raise RuntimeError("障害注入: 受信後の失敗")
                    if enabled("visibility_overrun"):
                        time.sleep(17)
                    if queue != "file-events":
                        validate_event(body)
                    handle(body)
                    if enabled("duplicate"):
                        handle(body)
                    sqs.delete_message(QueueUrl=url, ReceiptHandle=msg["ReceiptHandle"])
            except Exception:
                sqs.change_message_visibility(
                    QueueUrl=url,
                    ReceiptHandle=msg["ReceiptHandle"],
                    VisibilityTimeout=min(30, 2 ** min(attempt - 1, 5)),
                )
                raise

    background(queue, receive)
