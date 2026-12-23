from collections.abc import Iterator
import json
import re
import threading
import time
from uuid import uuid4
import grpc
import lab_pb2 as p
import lab_pb2_grpc as rpc
from sqlalchemy.engine import Connection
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
        if (
            r.quantity <= 0
            or not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{0,31}", r.sku)
            or (r.id and not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", r.id))
            or r.delivery not in ("", "outbox", "direct")
            or (r.manual_projection and r.delivery == "direct")
            or r.saga not in ("", "orchestration", "choreography")
        ):
            raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "注文パラメータが不正です")
        id = r.id or str(uuid4())
        with engine().begin() as db:
            sql(
                db,
                """INSERT INTO orders(id,sku,quantity,status,saga,delivery,headers,manual_projection)
                    VALUES(:id,:sku,:n,'reserving',:saga,:delivery,CAST(:ctx AS jsonb),:manual)
                    ON CONFLICT DO NOTHING""",
                id=id,
                sku=r.sku,
                n=r.quantity,
                saga=r.saga or "orchestration",
                delivery=r.delivery or "outbox",
                ctx=json.dumps(tel.carrier()),
                manual=r.manual_projection,
            )
            row = lookup(db, id)
            saved = (
                row["sku"],
                row["quantity"],
                row["delivery"],
                row["saga"],
                row["manual_projection"],
            )
            if saved != (
                r.sku,
                r.quantity,
                r.delivery or "outbox",
                r.saga or "orchestration",
                r.manual_projection,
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

    def Inspect(self, r: p.Key, c: grpc.ServicerContext) -> p.OrderInspection:
        with engine().connect().execution_options(isolation_level="REPEATABLE READ") as db:
            # 原本・投影・送受信記録を同じ時点のスナップショットで比較する。
            row = lookup(db, r.id)
            result = p.OrderInspection(
                original=order(row), manual_projection=row["manual_projection"]
            )
            view = sql(db, "SELECT * FROM order_view WHERE id=:id", id=r.id).mappings().first()
            if view:
                result.projection.CopyFrom(order(view))
            events = sql(
                db,
                """SELECT o.id, o.body, o.attempt, o.sent_at, i.event_id
                   FROM outbox o LEFT JOIN projection_inbox i ON i.event_id=o.id
                   WHERE o.body->>'aggregate_id'=:id ORDER BY o.seq""",
                id=r.id,
            )
            for item in events:
                result.events.add(
                    event_id=item.id,
                    event_type=item.body["event_type"],
                    data=order(item.body["data"]),
                    attempt=item.attempt,
                    sent=item.sent_at is not None,
                    received=item.event_id is not None,
                )
            return result

    def ApplyEvent(self, r: p.ProjectionStep, c: grpc.ServicerContext) -> p.Order:
        with engine().begin() as db:
            data = sql(
                db,
                "SELECT data FROM projection_inbox WHERE order_id=:oid AND event_id=:eid",
                oid=r.order_id,
                eid=r.event_id,
            ).scalar()
            if data is None:
                raise DomainError(grpc.StatusCode.NOT_FOUND, "この注文の受信記録がありません")
            apply_projection(db, data)
            view = sql(db, "SELECT * FROM order_view WHERE id=:id", id=r.order_id)
            return order(view.mappings().one())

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


def apply_projection(db: Connection, data: dict) -> None:
    # 各イベントは注文のスナップショット。新しい版だけを採用し、再配信や逆順到着を許す。
    sql(
        db,
        """INSERT INTO order_view VALUES(:id,:sku,:quantity,:status,:version,:saga)
           ON CONFLICT(id) DO UPDATE SET status=excluded.status,version=excluded.version
           WHERE order_view.version<excluded.version""",
        **data,
    )


def project(message: dict) -> None:
    data = message["data"]
    if data["id"] != message["aggregate_id"]:
        raise ValueError("注文 ID が一致しません")
    with engine().begin() as db:
        if lookup(db, data["id"])["manual_projection"]:
            # 演習では受信を永続化してから SQS に ACK し、投影のタイミングだけを学習者に委ねる。
            sql(
                db,
                """INSERT INTO projection_inbox(event_id,order_id,data)
                   VALUES(:eid,:oid,CAST(:data AS jsonb)) ON CONFLICT(event_id) DO NOTHING""",
                eid=message["event_id"],
                oid=data["id"],
                data=json.dumps(data),
            )
        else:
            apply_projection(db, data)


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
