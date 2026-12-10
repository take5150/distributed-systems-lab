from collections.abc import Iterator
import re
import threading
import time
from uuid import uuid4
import grpc
import lab_pb2 as p
import lab_pb2_grpc as rpc
from shared import telemetry as tel
from shared.events import background, consume, enqueue, event, publish, relay
from shared.rpc import DomainError, invoke, serve
from shared.store import engine, sql

FIELDS = "id,sku,quantity,status,version,saga"


def lookup(db, id, locked=False):
    row = (
        sql(db, "SELECT * FROM orders WHERE id=:id" + (" FOR UPDATE" if locked else ""), id=id)
        .mappings()
        .first()
    )
    if not row:
        raise DomainError(grpc.StatusCode.NOT_FOUND, "注文がありません")
    return row


def order(row):
    return p.Order(**{k: row[k] for k in FIELDS.split(",")})


def transition(db, row, status, kind):
    updated = (
        sql(
            db,
            "UPDATE orders SET status=:status,version=version+1 WHERE id=:id RETURNING *",
            status=status,
            id=row["id"],
        )
        .mappings()
        .one()
    )
    message = event(kind, row["id"], {k: updated[k] for k in FIELDS.split(",")})
    if kind != "order.created" or row["delivery"] == "outbox":
        enqueue(db, message)
    return order(updated), message


class Breaker:
    def __init__(self):
        self.lock = threading.Lock()
        self.failures = 0
        self.until = 0.0
        self.probing = False

    def reserve(self, request):
        with self.lock:
            if time.monotonic() < self.until or self.probing:
                raise DomainError(
                    grpc.StatusCode.UNAVAILABLE, "Inventory の Circuit Breaker が Open"
                )
            self.probing = self.failures >= 3
        try:
            result = invoke("inventory", "Reserve", request, timeout=1.2)
        except grpc.RpcError as exc:
            with self.lock:
                self.probing = False
                if exc.code() in (grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED):
                    self.failures += 1
                    if self.failures >= 3:
                        self.until = time.monotonic() + 5
                else:
                    self.failures = 0
            raise
        with self.lock:
            self.failures = 0
            self.probing = False
        return result


breaker = Breaker()


def reserve_pending(id):
    direct = None
    with engine().begin() as db:
        row = lookup(db, id, True)
        if row["status"] != "reserving":
            return order(row)
        with tel.observe("reserve-order", "saga", row["headers"]):
            try:
                breaker.reserve(
                    p.Reservation(order_id=id, sku=row["sku"], quantity=row["quantity"])
                )
            except grpc.RpcError as exc:
                if exc.code() not in (
                    grpc.StatusCode.NOT_FOUND,
                    grpc.StatusCode.FAILED_PRECONDITION,
                ):
                    raise
                result, _ = transition(db, row, "rejected", "order.rejected")
            else:
                result, message = transition(db, row, "accepted", "order.created")
                if row["delivery"] == "direct":
                    direct = message
    # 比較実験: commit 後に落ちると direct モードには再送の記録がない。
    if direct:
        try:
            publish(direct)
        except Exception as exc:
            raise DomainError(grpc.StatusCode.UNAVAILABLE, "注文保存後にイベント発行失敗") from exc
    return result


class Orders:
    def Create(self, r: p.NewOrder, c: grpc.ServicerContext) -> p.Order:
        import json

        if (
            r.quantity <= 0
            or not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{0,31}", r.sku)
            or (r.id and not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", r.id))
            or r.delivery not in ("", "outbox", "direct")
            or r.saga not in ("", "orchestration", "choreography")
        ):
            raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "注文パラメータが不正です")
        id = r.id or str(uuid4())
        with engine().begin() as db:
            sql(
                db,
                """INSERT INTO orders(id,sku,quantity,status,saga,delivery,headers)
                    VALUES(:id,:sku,:n,'reserving',:saga,:delivery,CAST(:ctx AS jsonb)) ON CONFLICT DO NOTHING""",
                id=id,
                sku=r.sku,
                n=r.quantity,
                saga=r.saga or "orchestration",
                delivery=r.delivery or "outbox",
                ctx=json.dumps(tel.carrier()),
            )
            row = lookup(db, id)
            if (row["sku"], row["quantity"], row["delivery"], row["saga"]) != (
                r.sku,
                r.quantity,
                r.delivery or "outbox",
                r.saga or "orchestration",
            ):
                raise DomainError(grpc.StatusCode.ALREADY_EXISTS, "同じ注文 ID に異なる内容")
        result = reserve_pending(id)
        if result.status == "rejected":
            raise DomainError(
                grpc.StatusCode.FAILED_PRECONDITION, "引当失敗。注文は rejected として記録"
            )
        return result

    def Get(self, r: p.Key, c: grpc.ServicerContext) -> p.Order:
        with engine().connect() as db:
            return order(lookup(db, r.id))

    def List(self, r: p.Empty, c: grpc.ServicerContext) -> p.Orders:
        with engine().connect() as db:
            return p.Orders(
                items=[
                    order(row)
                    for row in sql(db, "SELECT * FROM orders ORDER BY created_at DESC").mappings()
                ]
            )

    def Projection(self, r: p.Empty, c: grpc.ServicerContext) -> p.Orders:
        with engine().connect() as db:
            return p.Orders(
                items=[
                    order(row) for row in sql(db, "SELECT * FROM order_view ORDER BY id").mappings()
                ]
            )

    def Cancel(self, r: p.Key, c: grpc.ServicerContext) -> p.Order:
        with engine().begin() as db:
            row = lookup(db, r.id, True)
            if row["status"] == "cancelled":
                return order(row)
            if row["status"] not in ("accepted", "cancelling"):
                raise DomainError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "受付済みで請求開始前の注文だけキャンセルできます",
                )
            if row["status"] == "accepted":
                transition(db, row, "cancelling", "order.cancelling")
        return finish_cancel(r.id)

    def ClaimBilling(self, r: p.Key, c: grpc.ServicerContext) -> p.Order:
        with engine().begin() as db:
            row = lookup(db, r.id, True)
            if row["status"] == "accepted":
                return transition(db, row, "billing", "order.billing")[0]
            return order(row)

    def Watch(self, r: p.Key, c: grpc.ServicerContext) -> Iterator[p.Order]:
        version = -1
        while c.is_active():
            item = self.Get(r, c)
            if item.version != version:
                yield item
                version = item.version
            if item.status in ("completed", "compensated", "cancelled", "rejected"):
                return
            time.sleep(0.25)


def finish_cancel(id):
    # 解除前に意図を永続化する。応答消失後も請求開始を許さず、同じ解除を再開できる。
    with engine().begin() as db:
        row = lookup(db, id, True)
        if row["status"] != "cancelling":
            return order(row)
        invoke("inventory", "Release", p.Key(id=id))
        return transition(db, row, "cancelled", "order.cancelled")[0]


def on_result(message):
    kind, id = message["event_type"], message["aggregate_id"]
    with engine().begin() as db:
        row = lookup(db, id, True)
        if row["status"] in ("completed", "cancelled", "compensated"):
            return
        if kind == "billing.completed":
            transition(db, row, "completed", "order.completed")
        elif kind == "billing.failed":
            if row["saga"] == "orchestration":
                invoke("inventory", "Release", p.Key(id=id))
                transition(db, row, "compensated", "order.compensated")
            elif row["status"] != "compensating":
                transition(db, row, "compensating", "order.compensating")
        elif (
            kind == "inventory.released"
            and row["saga"] == "choreography"
            and row["status"] in ("billing", "compensating")
        ):
            transition(db, row, "compensated", "order.compensated")


def project(message):
    data = message["data"]
    with engine().begin() as db:
        sql(
            db,
            """INSERT INTO order_view VALUES(:id,:sku,:quantity,:status,:version,:saga)
              ON CONFLICT(id) DO UPDATE SET status=excluded.status,version=excluded.version
              WHERE order_view.version<excluded.version""",
            **data,
        )


def recover():
    with engine().connect() as db:
        pending = sql(
            db,
            "SELECT id,status FROM orders WHERE status IN ('reserving','cancelling') AND created_at<now()-interval '3 seconds' ORDER BY created_at",
        ).all()
    for id, status in pending:
        try:
            if status == "cancelling":
                finish_cancel(id)
            else:
                reserve_pending(id)
        except (grpc.RpcError, DomainError):
            break


def workers():
    background("outbox", relay)
    background("pending-reservations", recover, 2)
    consume("order-results", on_result)
    consume("order-view", project, "projection_paused")


if __name__ == "__main__":
    serve(
        rpc.add_OrderServiceServicer_to_server,
        Orders(),
        ["publish_failure", "paused", "projection_paused"],
        workers,
    )
