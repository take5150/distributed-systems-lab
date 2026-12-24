"""scenarios.sh からコンテナ停止の前後で呼び出す。Compose のソケットは使用しない。"""

import sys
import time
import httpx
from infra.client import client

http = httpx.Client(base_url="http://api-gateway:8000", timeout=10)
sku = "TEST-LIFECYCLE"


def wait(fn):
    for _ in range(120):
        if fn():
            return
        time.sleep(0.5)
    raise AssertionError("復旧待ちの期限超過")


def order(id):
    return http.post("/api/orders", json={"id": id, "sku": sku, "quantity": 1})


def state(id):
    return http.get("/api/orders/" + id).raise_for_status().json()["status"]


def overrun(on):
    http.put(
        "/api/lab/switches/billing", json={"name": "visibility_overrun", "enabled": on}
    ).raise_for_status()


def verify(stage):
    if stage in ("worker-resumed", "inventory-resumed"):
        # Worker の処理再開と BFF の gRPC 再接続は別々に進む。
        wait(lambda: http.get("/api/health/ready").status_code == 200)

    if stage == "before-stop":
        http.post(
            "/api/products", json={"sku": sku, "name": "停止試験", "stock": 4}
        ).raise_for_status()
        overrun(True)
        order("during-worker-stop").raise_for_status()
        sqs = client("sqs")
        url = sqs.get_queue_url(QueueName="billing")["QueueUrl"]
        wait(
            lambda: int(
                sqs.get_queue_attributes(
                    QueueUrl=url, AttributeNames=["ApproximateNumberOfMessagesNotVisible"]
                )["Attributes"]["ApproximateNumberOfMessagesNotVisible"]
            )
            > 0
        )
        overrun(False)
    elif stage == "worker-stopped":
        order("while-worker-down").raise_for_status()
        assert state("while-worker-down") == "accepted"
    elif stage == "worker-resumed":
        wait(
            lambda: all(
                state(id) == "completed" for id in ("during-worker-stop", "while-worker-down")
            )
        )
        bills = http.get("/api/invoices").raise_for_status().json()
        for id in ("during-worker-stop", "while-worker-down"):
            assert sum(b["order_id"] == id for b in bills) == 1
    elif stage == "inventory-stopped":
        response = order("while-inventory-down")
        assert (response.status_code, response.json().get("grpc_code")) in [
            (503, "UNAVAILABLE"),
            (504, "DEADLINE_EXCEEDED"),
        ], response.text
        assert state("while-inventory-down") == "reserving"
    elif stage == "inventory-resumed":
        wait(lambda: state("while-inventory-down") == "completed")
        assert http.get("/api/products/" + sku).json()["stock"] == 1
    elif stage == "database-stopped":
        assert http.get("/api/health/live").status_code == 200
        ready = http.get("/api/health/ready")
        assert ready.status_code == 503
        assert (
            ready.json()["checks"]["inventory"] == "down" and ready.json()["checks"]["s3"] == "up"
        )
    else:
        raise ValueError(stage)
    print("確認:", stage, flush=True)


if __name__ == "__main__":
    verify(sys.argv[1])
