"""比較演習専用の入口。障害設定を業務サービス全体に保存しない。"""

from concurrent.futures import ProcessPoolExecutor
from contextlib import ExitStack, contextmanager
from collections.abc import Iterator
from multiprocessing import get_context
from threading import Lock
from typing import Literal
from uuid import uuid4
import json

from fastapi import APIRouter, HTTPException
import lab_pb2 as p
from pydantic import BaseModel, Field

from infra.client import client
from shared.events import event
from shared.rpc import invoke, record
from .catalog import Sku
from .sample_consumer import consume_sample, prepare_worker

router = APIRouter(prefix="/api/lab/compare", tags=["分散処理の比較"])
running = Lock()


class Trial(BaseModel):
    id: str = Field(pattern=r"^trial-[a-z0-9-]{1,60}$")
    sku: Sku
    delay_ms: int = Field(default=0, strict=True, ge=0, le=2000)
    lose_response: bool = False


@router.post("/order", status_code=201)
def trial_order(data: Trial) -> dict:
    result = invoke("order", "Create", p.NewOrder(
        id=data.id, sku=data.sku, quantity=1, lab_delay_ms=data.delay_ms
    ))
    # 成功応答だけを捨て、利用者にはゲートウェイのタイムアウトを返す。
    if data.lose_response:
        raise HTTPException(504, detail="演習で注文の応答を破棄", headers={"X-Lab-Loss": "1"})
    return record(result)


@contextmanager
def temporary_queue() -> Iterator[str]:
    sqs = client("sqs")
    url = sqs.create_queue(QueueName="trial-" + uuid4().hex)["QueueUrl"]
    try:
        yield url
    finally:
        sqs.delete_queue(QueueUrl=url)


@router.post("/reverse/{order_id}")
def reverse(order_id: str) -> list[dict]:
    snapshot = invoke("order", "Inspect", p.Key(id=order_id))
    events = sorted(snapshot.events, key=lambda e: e.data.version, reverse=True)
    if (
        not snapshot.manual_projection
        or snapshot.original.status != "completed"
        or [e.data.version for e in events if e.received] != [3, 2, 1]
        or len(events) != 3
    ):
        raise HTTPException(409, "手動投影の完了注文と全3版の受信が必要です")
    sqs = client("sqs")
    rows = []
    with temporary_queue() as url:
        for item in events:
            # 1通ずつ受信・反映してから次を送る。Standard キューの順序には依存しない。
            # 投影には受信記録の内容を使うため、再配送するのはイベントへの参照だけ。
            sqs.send_message(QueueUrl=url, MessageBody=item.event_id)
            batch = sqs.receive_message(QueueUrl=url, WaitTimeSeconds=1).get("Messages", [])
            if not batch or batch[0]["Body"] != item.event_id:
                raise HTTPException(503, "イベント参照の再配送に失敗")
            step = p.ProjectionStep(order_id=order_id, event_id=batch[0]["Body"])
            view = invoke("order", "ApplyEvent", step)
            rows.append(dict(event_id=item.event_id, data=record(item.data), view=record(view)))
            sqs.delete_message(QueueUrl=url, ReceiptHandle=batch[0]["ReceiptHandle"])
    return rows


@router.post("/consumers/{mode}")
def consumers(mode: Literal["single", "triple", "contract"]) -> dict:
    if not running.acquire(blocking=False):
        raise HTTPException(409, "別の Consumer 演習が実行中です")
    try:
        return run_consumers(mode)
    finally:
        running.release()


def run_consumers(mode: str) -> dict:
    sqs = client("sqs")
    contract = mode == "contract"
    count = {"single": 1, "triple": 3, "contract": 2}[mode]
    cases = [(1, {"quantity": 1}), (1, {"quantity": 1, "unit": "個"}), (2, {"units": 1})]
    messages = [
        event("order.created", f"sample-{i}", data) | {"schema_version": version}
        for i, (version, data) in enumerate(cases if contract else [cases[0]] * 9)
    ]
    with ExitStack() as stack:
        jobs = []
        # 新旧の読者には同じイベントを別々に配り、水平分散時は全員で一つのキューを読む。
        for reader in ([1, 2] if contract else [0]):
            url = stack.enter_context(temporary_queue())
            sent = sqs.send_message_batch(QueueUrl=url, Entries=[
                {"Id": str(i), "MessageBody": json.dumps(msg)}
                for i, msg in enumerate(messages)
            ])
            if sent.get("Failed"):
                raise HTTPException(503, "実験用メッセージの送信に失敗")
            jobs.extend([(url, reader)] * (1 if contract else len(messages)))
        # gRPC のスレッドを fork せず、独立した Python プロセスで受信する。
        ctx = get_context("spawn")
        with ProcessPoolExecutor(
            count, mp_context=ctx, initializer=prepare_worker, initargs=(ctx.Barrier(count),)
        ) as pool:
            rows = [row for batch in pool.map(consume_sample, jobs) for row in batch]
        expected = {(reader, m["event_id"]) for _, reader in jobs for m in messages}
        if {(r["reader"], r["event_id"]) for r in rows} != expected:
            raise HTTPException(503, "重複または欠落を検出。再実行してください")
        elapsed = max(r.pop("end") for r in rows) - min(r.pop("start") for r in rows)
        return {"workers": count, "elapsed_ms": round(elapsed * 1000), "rows": rows}
