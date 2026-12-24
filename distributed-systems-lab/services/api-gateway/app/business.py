import asyncio
import contextlib
from typing import Annotated, Literal
from urllib.parse import quote
from uuid import uuid4
import grpc
import lab_pb2 as p
import lab_pb2_grpc as rpc
from fastapi import (
    APIRouter,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from pydantic import BaseModel, Field
from shared.rpc import OPTIONS, invoke, record
from .catalog import Sku

router = APIRouter(prefix="/api", tags=["業務"])


# Pydantic の入力モデル。Django の Form に近く、FastAPI が JSON を読み取って型や制約を確認してから
# create_order に渡す。注文の受付可否は、その先の Order と Inventory が判断する。
class OrderInput(BaseModel):
    sku: Sku
    quantity: Annotated[int, Field(strict=True, gt=0, le=2147483647)]
    id: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,80}$")] | None = None
    saga: Literal["orchestration", "choreography"] = "orchestration"
    delivery: Literal["outbox", "direct"] = "outbox"
    manual_projection: bool = False


# デコレーターは Django の URL パターンとビューの対応にあたる。POST /api/orders をこの関数に結び付ける。
@router.post("/orders", status_code=201)
def create_order(data: OrderInput):
    # HTTP 用の入力を gRPC 契約の NewOrder に詰め、別プロセスの Order.Create が返した注文を JSON に変換する。
    # 通常の新規注文では、Order が在庫引当と受付の保存を終えてから HTTP 201 が返る。請求はキュー経由で進む。
    return record(
        invoke(
            "order", "Create", p.NewOrder(**(data.model_dump() | {"id": data.id or str(uuid4())}))
        )
    )


@router.get("/orders")
def orders(projected: bool = False):
    return [
        record(i) for i in invoke("order", "Projection" if projected else "List", p.Empty()).items
    ]


@router.get("/orders/{id}")
def get_order(id: str):
    return record(invoke("order", "Get", p.Key(id=id)))


@router.post("/orders/{id}/cancel")
def cancel(id: str):
    return record(invoke("order", "Cancel", p.Key(id=id)))


@router.get("/invoices")
def invoices():
    return [record(i) for i in invoke("billing", "List", p.Empty()).items]


@router.get("/files")
def files():
    return [record(i) for i in invoke("file", "List", p.Empty()).items]


@router.put("/files")
async def upload(key: str, request: Request):
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 8 * 1024 * 1024:
            raise HTTPException(413, "最大 8 MiB")
    message = p.FileData(
        key=key,
        content=bytes(body),
        content_type=request.headers.get("content-type", "application/octet-stream"),
    )
    return record(await asyncio.to_thread(invoke, "file", "Put", message))


# 請求一覧が返した S3 キーを使って File.Get を呼ぶ。File が取得したバイト列をダウンロード応答にする。
@router.get("/files/content")
def download(key: str, version: str = ""):
    obj = invoke("file", "Get", p.FileKey(key=key, version=version))
    filename = key.rsplit("/", 1)[-1] or "download"
    return Response(
        obj.content,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/files/metadata")
def metadata(key: str, version: str = ""):
    return record(invoke("file", "Head", p.FileKey(key=key, version=version)))


@router.get("/files/url")
def sign(key: str, version: str = ""):
    return {"url": invoke("file", "Sign", p.FileKey(key=key, version=version)).id}


@router.delete("/files", status_code=204)
def delete_file(key: str, version: str = ""):
    invoke("file", "Delete", p.FileKey(key=key, version=version))
    return Response(status_code=204)


@router.get("/files/events")
def file_events():
    return [record(i) for i in invoke("file", "History", p.Empty()).items]


@router.get("/notifications")
def notifications(after: int = Query(0, ge=0)):
    return [record(i) for i in invoke("notification", "History", p.Count(count=after)).items]


# ブラウザとの WebSocket を開き、Notification.Watch の gRPC ストリームを JSON 通知として中継する。
# after はブラウザが前回受け取った通知の連番。再接続時はその続きから取得できる。
@router.websocket("/ws")
async def socket(ws: WebSocket, after: int = Query(0, ge=0)):
    await ws.accept()
    async with grpc.aio.insecure_channel("notification-service:50051", options=OPTIONS) as channel:
        stream = rpc.NotificationStub(channel).Watch(p.Count(count=after))

        async def forward():
            async for item in stream:
                await ws.send_json({"type": "notification", "data": record(item)})

        async def listen():
            while True:
                message = await ws.receive_text()
                await ws.send_json({"type": "pong", "data": message[:128]})

        tasks = [asyncio.create_task(fn()) for fn in (forward, listen)]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        except (WebSocketDisconnect, grpc.RpcError):
            pass
        finally:
            stream.cancel()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            with contextlib.suppress(RuntimeError):
                await ws.close()
