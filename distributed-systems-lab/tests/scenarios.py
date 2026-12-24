"""専用 Compose プロジェクトでのみ実行する状態を持つ実験。scripts/scenarios.sh を使用。"""

import json
import os
import time
from contextlib import contextmanager
from uuid import uuid4

import httpx
import pytest
import lab_pb2 as p
from infra.client import client
from shared.rpc import invoke

pytestmark = pytest.mark.skipif(os.getenv("LAB_ISOLATED") != "1", reason="専用のラボで実行")
http = httpx.Client(base_url="http://frontend:5173", timeout=10)


def wait(fn, limit=45):
    end = time.monotonic() + limit
    value = None
    while time.monotonic() < end:
        value = fn()
        if value:
            return value
        time.sleep(0.25)
    raise AssertionError(f"条件未達: {value}")


def flag(service, name, on):
    return http.put(
        f"/api/lab/switches/{service}", json={"name": name, "enabled": on}
    ).raise_for_status()


@contextmanager
def setting(service, name):
    flag(service, name, True)
    try:
        yield
    finally:
        flag(service, name, False)


def product():
    sku = "TEST-" + uuid4().hex[:12].upper()
    http.post(
        "/api/products", json={"sku": sku, "name": "シナリオ商品", "stock": 10}
    ).raise_for_status()
    return sku


def new(sku, **fields):
    return (
        http.post("/api/orders", json={"sku": sku, "quantity": 2, **fields})
        .raise_for_status()
        .json()
    )


def state(id):
    return http.get("/api/orders/" + id).raise_for_status().json()["status"]


def qty(sku):
    return http.get("/api/products/" + sku).raise_for_status().json()["stock"]


def queue_count(name):
    sqs = client("sqs")
    url = sqs.get_queue_url(QueueName=name)["QueueUrl"]
    return int(
        sqs.get_queue_attributes(QueueUrl=url, AttributeNames=["ApproximateNumberOfMessages"])[
            "Attributes"
        ]["ApproximateNumberOfMessages"]
    )


def test_normal_duplicate_docs_and_streams():
    sku = product()
    assert invoke("inventory", "ImportStock", iter([p.Stock(sku=sku, stock=12)])).count == 1
    assert [x.stock for x in invoke("inventory", "StockSession", iter([p.Key(id=sku)]))] == [12]
    with setting("billing", "duplicate"):
        order = new(sku)
        id = order["id"]
        statuses = [x.status for x in invoke("order", "Watch", p.Key(id=id), timeout=30)]
        assert statuses[-1] == "completed"
    assert qty(sku) == 10
    (invoice,) = [i for i in http.get("/api/invoices").json() if i["order_id"] == id]
    for field, signature in [("pdf", b"%PDF"), ("csv", b"order_id,sku,quantity")]:
        key = invoice[field]
        assert http.get("/api/files/content", params={"key": key}).content.startswith(signature)
        assert http.get("/api/files/metadata", params={"key": key}).json()["version"]
        signed = http.get("/api/files/url", params={"key": key}).json()["url"]
        assert "127.0.0.1" in signed and "X-Amz-Signature=" in signed
    wait(lambda: any(e["key"] == invoice["pdf"] for e in http.get("/api/files/events").json()))
    results = http.get("/api/lab/compare/" + id).raise_for_status().json()
    assert (
        results[0]["response"] == results[1]["response"]["data"]["order"] == results[2]["response"]
    )
    assert all(r["rpc_counts"] == {"order": 1} for r in results)
    assert all(r["response_bytes"] > 0 for r in results)
    missing = http.get("/api/lab/compare/no-such-order").json()
    assert (
        missing[0]["status"] == 404
        and "errors" in missing[1]["response"]
        and missing[2]["status"] == "NOT_FOUND"
    )


def test_manual_projection_isolated_replay():
    sku = product()
    order = new(sku, manual_projection=True)
    path = "/api/lab/orders/" + order["id"]
    other = new(sku)

    def inspect():
        return http.get(path).raise_for_status().json()

    def ready():
        snapshot = inspect()
        events = snapshot["events"]
        return (
            len(events) == 3
            and all(e["received"] and e["sent"] for e in events)
            and any(n["event_type"] == "billing.completed" for n in snapshot["notices"])
        )

    wait(ready)
    snapshot = inspect()
    assert snapshot["manual_projection"] and "projection" not in snapshot
    assert snapshot["original"]["status"] == "completed"
    first, second, latest = snapshot["events"]
    assert [e["data"]["version"] for e in snapshot["events"]] == [1, 2, 3]
    assert all(n["order_id"] == order["id"] for n in snapshot["notices"])
    other_path = "/api/lab/orders/" + other["id"]
    wait(lambda: http.get(other_path).json().get("projection", {}).get("status") == "completed")
    assert http.post(other_path + "/projection/" + first["event_id"]).status_code == 404
    for item, expected in [(first, 1), (latest, 3), (second, 3), (latest, 3)]:
        result = http.post(path + "/projection/" + item["event_id"]).raise_for_status()
        assert result.json()["version"] == expected
    assert inspect()["projection"] == snapshot["original"]
    assert qty(sku) == 6


def test_pause_resume_and_cancel():
    sku = product()
    with setting("billing", "paused"):
        time.sleep(1.6)  # 進行中のロングポーリングが完了するまで待つ
        id = new(sku)["id"]
        other = new(sku)["id"]
        wait(lambda: queue_count("billing") >= 2)
        assert state(id) == "accepted"
        assert http.post("/api/orders/" + other + "/cancel").json()["status"] == "cancelled"
    wait(lambda: state(id) == "completed")
    assert qty(sku) == 8


def test_retry_dlq_redrive():
    sku = product()
    with setting("billing", "processing_failure"):
        id = new(sku)["id"]
        wait(lambda: queue_count("billing-dlq") > 0, 60)
        assert state(id) == "accepted"
    assert http.post("/api/lab/queues/billing-dlq/redrive").json()["redriven"] == 1
    wait(lambda: state(id) == "completed")
    assert queue_count("billing-dlq") == 0


def test_direct_loss_outbox_recovery_and_projection():
    sku = product()
    lost = str(uuid4())
    with setting("order", "projection_paused"):
        with setting("order", "publish_failure"):
            r = http.post(
                "/api/orders", json={"sku": sku, "quantity": 1, "id": lost, "delivery": "direct"}
            )
            assert r.status_code == 503 and state(lost) == "accepted"
            id = new(sku)["id"]
            assert state(id) == "accepted"
        wait(lambda: state(id) == "completed")
        assert id not in [o["id"] for o in http.get("/api/orders?projected=true").json()]
    wait(
        lambda: any(
            o["id"] == id and o["status"] == "completed"
            for o in http.get("/api/orders?projected=true").json()
        )
    )
    assert state(lost) == "accepted"


@pytest.mark.parametrize("saga", ["orchestration", "choreography"])
def test_compensation(saga):
    sku = product()
    with setting("billing", "reject_billing"):
        id = new(sku, saga=saga)["id"]
        wait(lambda: state(id) == "compensated")
    assert qty(sku) == 10
    invoke("inventory", "Release", p.Key(id=id))
    assert qty(sku) == 10
    (bill,) = [b for b in http.get("/api/invoices").json() if b["order_id"] == id]
    assert bill["status"] == "failed" and not bill["pdf"]


def test_graphql_n_plus_one_and_mutation():
    sku = product()
    payload = {
        "query": "mutation($sku:String!){registerOrder(sku:$sku,quantity:1){id}}",
        "variables": {"sku": sku},
    }
    assert http.post("/graphql", json=payload).json()["data"]["registerOrder"]["id"]
    counts = []
    for batched in ("false", "true"):
        query = "{orders{id product(batched:" + batched + "){sku}}}"
        res = http.post("/graphql", json={"query": query})
        assert res.json()["data"]["orders"]
        counts.append(json.loads(res.headers["X-RPC-Counts"])["inventory"])
    assert counts[0] > 1 and counts[1] == 1


def test_deadline_breaker_and_pending_order_recovery():
    sku = product()
    ids = []
    with setting("inventory", "delay"):
        for _ in range(4):
            oid = str(uuid4())
            ids.append(oid)
            r = http.post("/api/orders", json={"id": oid, "sku": sku, "quantity": 1})
            assert r.status_code in (503, 504)
        assert "Circuit Breaker" in r.json()["detail"]
    wait(lambda: all(state(id) == "completed" for id in ids))
    assert qty(sku) == 6


def test_queue_peek_delay_and_send_failure():
    path = "/api/lab/queues/lab.fifo"
    with setting("gateway", "sqs_send_failure"):
        assert http.post(path + "/send", json={"body": "peek"}).status_code == 503
    body = "fifo-" + uuid4().hex
    http.post(path + "/send", json={"body": body}).raise_for_status()
    for _ in range(2):
        assert body in http.get(path + "/peek").raise_for_status().text
    received = http.post(path + "/receive").json()[0]
    assert received["Body"] == body and received["Attributes"]["ApproximateReceiveCount"] == "1"
    http.post(path + "/delete", json={"receipt": received["ReceiptHandle"]}).raise_for_status()
    assert body not in http.get(path + "/peek").text
    # DLQ に投入した教材用メッセージで Standard Queue の遅延を測る。
    path = "/api/lab/queues/file-events-dlq"
    http.post(path + "/send", json={"body": body, "delay": 3}).raise_for_status()
    assert not http.post(path + "/receive").json()
    received = wait(lambda: http.post(path + "/receive").json())[0]
    assert received["Body"] == body
    http.post(path + "/delete", json={"receipt": received["ReceiptHandle"]}).raise_for_status()


def test_concurrent_idempotent_order_and_insufficient_stock():
    from concurrent.futures import ThreadPoolExecutor

    sku, oid = product(), str(uuid4())
    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(lambda _: new(sku, id=oid), range(4)))
    assert all(row["id"] == oid for row in rows)
    wait(lambda: state(oid) == "completed")
    assert qty(sku) == 8
    r = http.post("/api/orders", json={"sku": sku, "id": oid, "quantity": 3})
    assert r.status_code == 409
    r = http.post("/api/orders", json={"sku": sku, "quantity": 12})
    assert r.status_code == 409 and qty(sku) == 8


def test_file_failure_and_version_read():
    key = "uploads/" + uuid4().hex
    with setting("file", "s3_failure"):
        assert http.put("/api/files", params={"key": key}, content=b"fail").status_code == 503
    first = http.put("/api/files", params={"key": key}, content=b"first").raise_for_status().json()
    http.put("/api/files", params={"key": key}, content=b"next").raise_for_status()
    assert (
        http.get("/api/files/content", params={"key": key, "version": first["version"]}).content
        == b"first"
    )
    assert http.get("/api/files/content", params={"key": key}).content == b"next"
    http.delete("/api/files", params={"key": key}).raise_for_status()
    assert http.get("/api/files/metadata", params={"key": key}).status_code == 404


def test_comparison_consumers():
    for mode, count in [("single", 1), ("triple", 3), ("contract", 2)]:
        response = http.post("/api/lab/compare/consumers/" + mode, timeout=30)
        result = response.raise_for_status().json()
        rows = result["rows"]
        assert len({r["worker"] for r in rows}) == count
        assert result["elapsed_ms"] > 0
        if mode == "contract":
            assert len(rows) == 6
            assert {r["event_id"] for r in rows if r["reader"] == 1} == {
                r["event_id"] for r in rows if r["reader"] == 2
            }
            for row in rows:
                assert row["result"].startswith("受理") == (row["version"] <= row["reader"])
        else:
            assert len(rows) == len({r["event_id"] for r in rows}) == 9


def test_comparison_lost_reply_and_delay():
    path = "/api/lab/compare/order"
    sku = product()
    body = {"id": "trial-" + uuid4().hex, "sku": sku}
    lost = http.post(path, json=body | {"lose_response": True})
    assert lost.status_code == 504 and lost.headers["X-Lab-Loss"] == "1"
    assert qty(sku) == 9
    http.post(path, json=body).raise_for_status()
    assert qty(sku) == 9
    second = body | {"id": "trial-" + uuid4().hex}
    http.post(path, json=second).raise_for_status()
    assert qty(sku) == 8
    third = body | {"id": "trial-" + uuid4().hex}
    assert http.post(path, json=third | {"delay_ms": 2001}).status_code == 422
    slow = http.post(path, json=third | {"delay_ms": 1600})
    assert slow.status_code == 504 and slow.json()["grpc_code"] == "DEADLINE_EXCEEDED"
    wait(lambda: state(third["id"]) == "completed")
    assert qty(sku) == 7


def test_comparison_reverse_delivery():
    order = new(product(), manual_projection=True)
    path = "/api/lab/orders/" + order["id"]
    wait(lambda: sum(e["received"] for e in http.get(path).json()["events"]) == 3)
    rows = http.post("/api/lab/compare/reverse/" + order["id"]).raise_for_status().json()
    assert [r["data"]["version"] for r in rows] == [3, 2, 1]
    assert [r["view"]["version"] for r in rows] == [3, 3, 3]
    assert http.get(path).json()["projection"]["status"] == "completed"
