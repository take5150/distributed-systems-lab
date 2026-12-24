import json
import time
from uuid import uuid4
from urllib.parse import quote
import grpc
import httpx
import lab_pb2 as p
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from infra.client import QUEUES, client, endpoint
from shared.rpc import SERVICES, invoke, record
from shared.telemetry import carrier
from .sources import lesson_sources

router = APIRouter(prefix="/api/lab", tags=["通信・障害演習"])

gateway_flags = {"sqs_send_failure": False}


@router.get("/sources")
def sources() -> dict:
    return lesson_sources()


# 演習画面の定期取得先。Order.Inspect の原本・読取モデル・送受信記録に、同じ注文の通知履歴を添える。
# Order 側は単一の DB スナップショットから取得し、通知履歴は別サービスへの RPC で取得する。
@router.get("/orders/{order_id}")
def inspect_order(order_id: str) -> dict:
    key = p.Key(id=order_id)
    result = record(invoke("order", "Inspect", key))
    try:
        result["notices"] = record(invoke("notification", "OrderHistory", key, timeout=1))["items"]
    except grpc.RpcError:
        # 通知を停止しても Order 側の送受信と投影を観察できるようにする。
        result["notices"] = None
    return result


# 手動反映では注文 ID と受信済みイベント ID を Order.ApplyEvent に渡す。
# イベント本体は Order が自分の DB から読み、反映後の読取モデルを返す。
@router.post("/orders/{order_id}/projection/{event_id}")
def apply_event(order_id: str, event_id: str) -> dict:
    step = p.ProjectionStep(order_id=order_id, event_id=event_id)
    return record(invoke("order", "ApplyEvent", step))


class Flag(BaseModel):
    name: str
    enabled: bool


@router.get("/switches")
def switches():
    result = {"gateway": gateway_flags.copy()}
    for name in SERVICES:
        try:
            result[name] = dict(invoke(name, "Status", p.Empty(), control=True, timeout=1).flags)
        except grpc.RpcError:
            result[name] = None
    return result


@router.put("/switches/{service}")
def configure(service: str, data: Flag):
    if service == "gateway" and data.name in gateway_flags:
        gateway_flags[data.name] = data.enabled
        return gateway_flags.copy()
    if service not in SERVICES:
        raise HTTPException(404, "不明なサービス")
    return dict(invoke(service, "Configure", p.Switch(**data.model_dump()), control=True).flags)


def url(name):
    names = set(QUEUES) | {
        q.removesuffix(".fifo") + "-dlq" + (".fifo" if q.endswith(".fifo") else "") for q in QUEUES
    }
    if name not in names:
        raise HTTPException(404, "不明なキュー")
    return client("sqs").get_queue_url(QueueName=name)["QueueUrl"]


class Message(BaseModel):
    body: str = Field(min_length=1, max_length=65536)
    delay: int = Field(0, ge=0, le=900)
    group: str = Field("demo", min_length=1, max_length=128)


@router.get("/queues/{name}/peek")
def peek(name: str):
    response = httpx.get(
        endpoint() + "/_aws/sqs/messages",
        params={"QueueUrl": url(name), "ShowInvisible": "true", "ShowDelayed": "true"},
        headers={"Accept": "application/json"},
        timeout=4,
    )
    response.raise_for_status()
    return response.json()["ReceiveMessageResponse"]["ReceiveMessageResult"] or {}


def send_message(**params):
    if gateway_flags["sqs_send_failure"]:
        raise HTTPException(503, "障害注入: SQS SendMessage 失敗")
    return client("sqs").send_message(**params)


@router.post("/queues/{name}/send")
def send(name: str, data: Message):
    options = {"DelaySeconds": data.delay}
    if name.endswith(".fifo"):
        if data.delay:
            raise HTTPException(422, "FIFO の個別遅延は設定できません")
        options = {"MessageGroupId": data.group}
    return send_message(QueueUrl=url(name), MessageBody=data.body, **options)["MessageId"]


@router.post("/queues/{name}/receive")
def receive(name: str):
    return (
        client("sqs")
        .receive_message(QueueUrl=url(name), WaitTimeSeconds=1, AttributeNames=["All"])
        .get("Messages", [])
    )


class Receipt(BaseModel):
    receipt: str


@router.post("/queues/{name}/delete")
def delete(name: str, data: Receipt):
    client("sqs").delete_message(QueueUrl=url(name), ReceiptHandle=data.receipt)
    return {"deleted": True}


@router.post("/queues/{name}/redrive")
def redrive(name: str):
    source = name.removesuffix(".fifo")
    if not source.endswith("-dlq"):
        raise HTTPException(422, "DLQ を選択してください")
    destination = source.removesuffix("-dlq") + (".fifo" if name.endswith(".fifo") else "")
    messages = receive(name)
    for msg in messages:
        options = {}
        if name.endswith(".fifo"):
            options = {
                "MessageGroupId": msg["Attributes"]["MessageGroupId"],
                "MessageDeduplicationId": str(uuid4()),
            }
        send_message(QueueUrl=url(destination), MessageBody=msg["Body"], **options)
        delete(name, Receipt(receipt=msg["ReceiptHandle"]))
    return {"redriven": len(messages)}


@router.get("/compare/{id}")
def compare(id: str):
    # 同じ BFF コンテナから本物の HTTP/GraphQL と gRPC を計測する。
    query = "query($id:String!){order(id:$id){id sku quantity status version saga}}"
    results = []
    with httpx.Client(base_url="http://127.0.0.1:8000", headers=carrier(), timeout=8) as http:
        for protocol in ["REST", "GraphQL", "gRPC"]:
            start = time.perf_counter()
            if protocol == "gRPC":
                req = p.Key(id=id)
                description = {"id": id}
                sent = req.ByteSize()
                try:
                    reply = invoke("order", "Get", req)
                    response, status, size = record(reply), "OK", reply.ByteSize()
                except grpc.RpcError as exc:
                    response, status, size = exc.details(), exc.code().name, 0
            else:
                req = (
                    http.build_request("GET", "/api/orders/" + quote(id, safe=""))
                    if protocol == "REST"
                    else http.build_request(
                        "POST", "/graphql", json={"query": query, "variables": {"id": id}}
                    )
                )
                description = {
                    "method": req.method,
                    "path": req.url.path,
                    "body": req.content.decode(),
                }
                sent = len(req.content)
                reply = http.send(req)
                response, status, size = reply.json(), reply.status_code, len(reply.content)
            results.append(
                dict(
                    protocol=protocol,
                    request=description,
                    rpc_counts={"order": 1}
                    if protocol == "gRPC"
                    else json.loads(reply.headers["X-RPC-Counts"]),
                    server_timing=None
                    if protocol == "gRPC"
                    else reply.headers.get("Server-Timing"),
                    response=response,
                    status=status,
                    elapsed_ms=round((time.perf_counter() - start) * 1000, 3),
                    request_bytes=sent,
                    response_bytes=size,
                    encoding="Protobuf" if protocol == "gRPC" else "JSON",
                )
            )
    return results


@router.post("/streams/import")
def import_stock(items: list[dict]):
    try:
        requests = [p.Stock(**item) for item in items]
    except (ValueError, TypeError) as exc:
        raise HTTPException(422, "sku と整数 stock を指定") from exc
    return record(invoke("inventory", "ImportStock", iter(requests)))


@router.post("/streams/session")
def stock_session(skus: list[str]):
    return [record(x) for x in invoke("inventory", "StockSession", iter(p.Key(id=s) for s in skus))]


@router.get("/streams/watch/{id}")
def watch(id: str):
    from fastapi.responses import StreamingResponse

    def lines():
        stream = invoke("order", "Watch", p.Key(id=id), timeout=30)
        try:
            for item in stream:
                yield json.dumps(record(item)) + "\n"
        finally:
            stream.cancel()

    return StreamingResponse(lines(), media_type="application/x-ndjson")
