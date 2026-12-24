"""一時キュー専用。業務キューの検証規則や請求データは変更しない。"""

import json
import os
import time

from infra.client import client


def decode(message: dict, reader: int) -> str:
    version = message["schema_version"]
    if version == 1:
        field = "quantity"
    elif version == 2 and reader == 2:
        field = "units"
    else:
        return "未対応の版"
    value = message["data"].get(field)
    return f"受理 · {value} 個" if type(value) is int and value > 0 else "数量が不正"


def prepare_worker(barrier) -> None:
    client("sqs")
    barrier.wait(timeout=10)


def consume_sample(job: tuple[str, int]) -> list[dict]:
    url, reader = job
    # 契約比較では一つのプロセスが同じ版の読者として全ケースを読む。
    return [receive(url, reader) for _ in range(3 if reader else 1)]


def receive(url: str, reader: int) -> dict:
    sqs = client("sqs")
    start = time.monotonic()
    response = sqs.receive_message(QueueUrl=url, MaxNumberOfMessages=1, WaitTimeSeconds=1)
    if not response.get("Messages"):
        raise RuntimeError("演習メッセージを取得できません")
    receipt = response["Messages"][0]
    message = json.loads(receipt["Body"])
    if not reader:
        time.sleep(0.25)
    result = decode(message, reader or 1)
    # 未対応も観測結果として記録し、演習専用のメッセージを削除する。
    sqs.delete_message(QueueUrl=url, ReceiptHandle=receipt["ReceiptHandle"])
    return dict(start=start, end=time.monotonic(), worker=os.getpid(), reader=reader,
                event_id=message["event_id"], version=message["schema_version"],
                data=message["data"], result=result)
