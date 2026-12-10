import grpc
import csv
import io
from botocore.exceptions import ClientError
from reportlab.pdfgen.canvas import Canvas
import lab_pb2 as p
import lab_pb2_grpc as rpc
from infra.client import BUCKET, client
from shared.events import background, consume, enqueue, event, relay
from shared.rpc import enabled, invoke, serve
from shared.store import engine, lock, sql
from shared.telemetry import carrier


def documents(order):
    csv_buffer = io.StringIO()
    writer = csv.writer(csv_buffer)
    writer.writerow(["order_id", "sku", "quantity"])
    writer.writerow([order.id, order.sku, order.quantity])
    pdf_buffer = io.BytesIO()
    page = Canvas(pdf_buffer, invariant=True)
    page.setTitle("Lab invoice")
    for y, line in enumerate(["Invoice", order.id, order.sku, f"Quantity: {order.quantity}"]):
        page.drawString(72, 760 - y * 24, line)
    page.save()
    return [
        ("pdf", "application/pdf", pdf_buffer.getvalue()),
        ("csv", "text/csv", csv_buffer.getvalue().encode()),
    ]


def put_once(key, media, body):
    s3 = client("s3")
    try:
        s3.head_object(Bucket=BUCKET, Key=key)
    except ClientError as exc:
        if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 404:
            raise
        s3.put_object(Bucket=BUCKET, Key=key, Body=body, ContentType=media, Metadata=carrier())


def bill(message):
    if message["event_type"] != "order.created":
        return
    id = message["aggregate_id"]
    with engine().begin() as db:
        # 同じ注文を処理する複数の配送を直列化。部分的な S3 成功は同じキーから再開。
        lock(db, id)
        if sql(
            db,
            "SELECT 1 FROM invoices WHERE order_id=:id OR event_id=:eid",
            id=id,
            eid=message["event_id"],
        ).first():
            return
        order = invoke("order", "ClaimBilling", p.Key(id=id))
        if order.status != "billing":
            return
        failed = enabled("reject_billing", db)
        keys = {"pdf": "", "csv": ""}
        if not failed:
            for ext, media, body in documents(order):
                keys[ext] = f"invoices/{id}.{ext}"
                if enabled("s3_failure", db):
                    raise RuntimeError("障害注入: S3 保存失敗")
                put_once(keys[ext], media, body)
        status = "failed" if failed else "completed"
        sql(
            db,
            "INSERT INTO invoices VALUES(:id,:eid,:status,:pdf,:csv)",
            id=id,
            eid=message["event_id"],
            status=status,
            **keys,
        )
        enqueue(db, event("billing." + status, id, {"saga": order.saga, **keys}))


class Billing:
    def List(self, r: p.Empty, c: grpc.ServicerContext) -> p.Invoices:
        with engine().connect() as db:
            return p.Invoices(
                items=[
                    p.Invoice(**row)
                    for row in sql(
                        db, "SELECT order_id,status,pdf,csv FROM invoices ORDER BY order_id"
                    ).mappings()
                ]
            )


def workers():
    background("outbox", relay)
    consume("billing", bill)


if __name__ == "__main__":
    serve(
        rpc.add_BillingServicer_to_server,
        Billing(),
        [
            "paused",
            "processing_failure",
            "visibility_overrun",
            "duplicate",
            "reject_billing",
            "s3_failure",
            "publish_failure",
        ],
        workers,
    )
