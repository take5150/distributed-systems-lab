from collections.abc import Iterator
import grpc
import json
import time
import lab_pb2 as p
import lab_pb2_grpc as rpc
from shared.events import consume
from shared.rpc import serve
from shared.store import engine, lock, sql


def notify(message):
    # notification キューで受けたイベントを履歴にする。連番はこの DB で保存した順で、Order の状態の版とは別。
    # 複数の Outbox から届くため、請求完了の通知が請求開始の通知より先に記録されることもある。
    with engine().begin() as db:
        # カーソル値を commit 順に採番し、再接続するクライアントの取りこぼしを防ぐ。
        lock(db, "notice-sequence")
        sql(
            db,
            """INSERT INTO notices(event_id,event_type,order_id,detail) VALUES(:id,:kind,:oid,:detail)
              ON CONFLICT(event_id) DO NOTHING""",
            id=message["event_id"],
            kind=message["event_type"],
            oid=message["aggregate_id"],
            detail=json.dumps(message["data"], ensure_ascii=False),
        )


class Notification:
    def OrderHistory(self, r: p.Key, c: grpc.ServicerContext) -> p.Notices:
        with engine().connect() as db:
            rows = sql(
                db, "SELECT * FROM notices WHERE order_id=:id ORDER BY sequence", id=r.id
            ).mappings()
            return p.Notices(items=[p.Notice(**row) for row in rows])

    def History(self, r: p.Count, c: grpc.ServicerContext) -> p.Notices:
        with engine().connect() as db:
            rows = sql(
                db, "SELECT * FROM notices WHERE sequence>:n ORDER BY sequence LIMIT 200", n=r.count
            ).mappings()
            return p.Notices(items=[p.Notice(**row) for row in rows])

    # 通知の連番をカーソルにして、それより後に保存された行を gRPC ストリームで順に BFF に渡す。
    def Watch(self, r: p.Count, c: grpc.ServicerContext) -> Iterator[p.Notice]:
        cursor = r.count
        while c.is_active():
            items = self.History(p.Count(count=cursor), c).items
            for item in items:
                yield item
                cursor = item.sequence
            if not items:
                time.sleep(0.4)


if __name__ == "__main__":
    serve(
        rpc.add_NotificationServicer_to_server,
        Notification(),
        ["paused", "processing_failure", "duplicate"],
        lambda: consume("notification", notify),
    )
