from collections.abc import Iterator
from sqlalchemy import select
from catalog_schema import Product
import re
import time
import grpc
import lab_pb2 as p
import lab_pb2_grpc as rpc
from shared.events import background, consume, enqueue, event, relay
from shared.rpc import DomainError, enabled, serve
from shared.store import engine, lock, sql


def product(db, sku: str, locked=False) -> p.Product:
    query = select(Product.__table__).where(Product.sku == sku)
    row = db.execute(query.with_for_update() if locked else query).mappings().first()
    if not row:
        raise DomainError(grpc.StatusCode.NOT_FOUND, "商品がありません")
    return p.Product(**row)


def valid_sku(sku):
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{0,31}", sku):
        raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "SKU の形式が不正です")


def change(db, sku, stock, name=None):
    current = product(db, sku, True)
    reserved = sql(
        db,
        "SELECT COALESCE(sum(quantity),0) FROM reservations WHERE sku=:sku AND NOT released AND NOT consumed",
        sku=sku,
    ).scalar()
    if not 0 <= stock <= 2147483647 - reserved or (
        name is not None and not 1 <= len(name.strip()) <= 100
    ):
        raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "在庫数または商品名が不正です")
    sql(
        db,
        "UPDATE products SET stock=:stock,name=:name WHERE sku=:sku",
        sku=sku,
        stock=stock,
        name=current.name if name is None else name.strip(),
    )
    enqueue(db, event("inventory.changed", sku, {"stock": stock}))
    return product(db, sku)


class Inventory:
    def Get(self, r: p.Key, c: grpc.ServicerContext) -> p.Product:
        with engine().connect() as db:
            return product(db, r.id)

    def List(self, r: p.Empty, c: grpc.ServicerContext) -> p.Products:
        with engine().connect() as db:
            return p.Products(
                items=[
                    p.Product(**row)
                    for row in sql(db, "SELECT * FROM products ORDER BY sku").mappings()
                ]
            )

    def Batch(self, r: p.Keys, c: grpc.ServicerContext) -> p.Products:
        with engine().connect() as db:
            rows = sql(db, "SELECT * FROM products WHERE sku=ANY(:ids)", ids=list(r.ids)).mappings()
            return p.Products(items=[p.Product(**row) for row in rows])

    def Create(self, r: p.Product, c: grpc.ServicerContext) -> p.Product:
        valid_sku(r.sku)
        if not 1 <= len(r.name.strip()) <= 100 or r.stock < 0:
            raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "商品名または在庫数が不正です")
        with engine().begin() as db:
            if not sql(
                db,
                "INSERT INTO products VALUES(:sku,:name,:stock) ON CONFLICT DO NOTHING RETURNING sku",
                sku=r.sku,
                name=r.name.strip(),
                stock=r.stock,
            ).first():
                raise DomainError(grpc.StatusCode.ALREADY_EXISTS, "この SKU は登録済みです")
            enqueue(db, event("inventory.changed", r.sku, {"stock": r.stock}))
            return product(db, r.sku)

    def Replace(self, r: p.Product, c: grpc.ServicerContext) -> p.Product:
        with engine().begin() as db:
            return change(db, r.sku, r.stock, r.name)

    def SetStock(self, r: p.Stock, c: grpc.ServicerContext) -> p.Product:
        with engine().begin() as db:
            return change(db, r.sku, r.stock)

    def Delete(self, r: p.Key, c: grpc.ServicerContext) -> p.Empty:
        with engine().begin() as db:
            product(db, r.id, True)
            if sql(
                db,
                "SELECT 1 FROM reservations WHERE sku=:sku AND NOT released AND NOT consumed LIMIT 1",
                sku=r.id,
            ).first():
                raise DomainError(grpc.StatusCode.FAILED_PRECONDITION, "引当済みの商品です")
            sql(db, "DELETE FROM products WHERE sku=:sku", sku=r.id)
            enqueue(db, event("inventory.deleted", r.id, {}))
        return p.Empty()

    def Reserve(self, r: p.Reservation, c: grpc.ServicerContext) -> p.Product:
        # r は引当依頼（注文 ID、商品 SKU、数量）、c は gRPC のリクエスト状態。
        # Order からの再試行でも、同じ注文の在庫を二重に減らさない。
        # 遅延を再現する設定が有効なら、応答前に 3 秒待つ。
        if enabled("delay"):
            time.sleep(3)
        elif r.lab_delay_ms:
            time.sleep(min(r.lab_delay_ms, 2000) / 1000)
        # 待機中などに呼び出しがキャンセルされたり、期限切れになったりしていないか確認する。
        if not c.is_active():
            raise DomainError(grpc.StatusCode.DEADLINE_EXCEEDED, "引当の期限超過")
        # 注文を識別でき、引当数量が正の数であることを確認する。
        if not r.order_id or r.quantity <= 0:
            raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "注文 ID と正の数量が必要です")
        # db は DB 接続。引当の記録、在庫の減算、イベントの登録をまとめて確定する。
        # 途中で例外が起きた場合は、これらの変更をまとめて取り消す。
        with engine().begin() as db:
            # 同じ注文 ID の処理が同時に進まないようロックする。
            lock(db, r.order_id)
            # item は対象商品。商品行もロックして、同時更新による在庫の食い違いを防ぐ。
            # 商品が存在しなければ product() がエラーを返す。
            item = product(db, r.sku, True)
            # prior は同じ注文 ID の過去の引当。なければ None。
            # mappings() で列名から値を取り出せる形式にし、first() で先頭行を得る。
            prior = (
                sql(db, "SELECT * FROM reservations WHERE order_id=:id", id=r.order_id)
                .mappings()
                .first()
            )
            if prior:
                # 解放済み・消費済み、または SKU や数量が違う場合は、同じ引当として扱えない。
                if (
                    prior["released"]
                    or prior["consumed"]
                    or (prior["sku"], prior["quantity"]) != (r.sku, r.quantity)
                ):
                    raise DomainError(grpc.StatusCode.FAILED_PRECONDITION, "引当内容が一致しません")
                # 同じ内容の再試行なら在庫を再度減らさず、現在の商品を返す。
                return item
            # 新しい引当では、残りの在庫が依頼数量以上あることを確認する。
            if item.stock < r.quantity:
                raise DomainError(grpc.StatusCode.FAILED_PRECONDITION, "在庫不足")
            # 注文 ID、SKU、数量を引当として記録する。:id、:sku、:n は SQL のパラメータ。
            sql(
                db,
                "INSERT INTO reservations(order_id,sku,quantity) VALUES(:id,:sku,:n)",
                id=r.order_id,
                sku=r.sku,
                n=r.quantity,
            )
            # 対象商品の在庫から引当数量を差し引く。
            sql(db, "UPDATE products SET stock=stock-:n WHERE sku=:sku", sku=r.sku, n=r.quantity)
            # 引当完了イベントを送信用に登録する。注文 ID と SKU、数量を含める。
            enqueue(
                db, event("inventory.reserved", r.order_id, {"sku": r.sku, "quantity": r.quantity})
            )
            # 更新後の商品を取得して返す。with を抜けるとトランザクションが確定する。
            return product(db, r.sku)

    def Release(self, r: p.Key, c: grpc.ServicerContext) -> p.Empty:
        with engine().begin() as db:
            lock(db, r.id)
            row = (
                sql(
                    db,
                    "UPDATE reservations SET released=true WHERE order_id=:id AND NOT released AND NOT consumed RETURNING sku,quantity",
                    id=r.id,
                )
                .mappings()
                .first()
            )
            if row:
                sql(
                    db,
                    "UPDATE products SET stock=stock+:n WHERE sku=:sku",
                    sku=row["sku"],
                    n=row["quantity"],
                )
                enqueue(db, event("inventory.released", r.id, dict(row)))
        return p.Empty()

    def ImportStock(self, stream: Iterator[p.Stock], c: grpc.ServicerContext) -> p.Count:
        with engine().begin() as db:
            count = 0
            for r in stream:
                change(db, r.sku, r.stock)
                count += 1
            return p.Count(count=count)

    def StockSession(self, stream: Iterator[p.Key], c: grpc.ServicerContext) -> Iterator[p.Product]:
        for item in stream:
            yield self.Get(item, c)


service = Inventory()


def settle(message):
    # 請求完了時は SQS から billing.completed を受け、受付時に確保した在庫を消費済みにする。
    if message["event_type"] == "billing.completed":
        with engine().begin() as db:
            sql(
                db,
                "UPDATE reservations SET consumed=true WHERE order_id=:id AND NOT released",
                id=message["aggregate_id"],
            )
    if message["event_type"] == "billing.failed" and message["data"]["saga"] == "choreography":
        service.Release(p.Key(id=message["aggregate_id"]), None)


def workers():
    background("outbox", relay)
    consume("inventory-saga", settle)


if __name__ == "__main__":
    serve(
        rpc.add_InventoryServicer_to_server,
        service,
        ["delay", "paused", "publish_failure"],
        workers,
    )
