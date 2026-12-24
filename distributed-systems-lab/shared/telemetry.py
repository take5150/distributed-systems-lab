import json
import os
import time
from contextlib import contextmanager
from contextvars import ContextVar
from uuid import uuid4

from opentelemetry import propagate, trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter
from prometheus_client import Counter, Histogram, Gauge

# ログとトレースに付けるサービス名。環境変数がなければ api-gateway を使う。
SERVICE = os.getenv("SERVICE", "api-gateway")
# トレースの生成元としてサービス名を登録する。
provider = TracerProvider(resource=Resource.create({"service.name": SERVICE}))
# 送信先が設定されている場合だけ、スパンをまとめて OTLP/gRPC で送信する。
# insecure=True は、この接続で TLS を使わない設定。
if target := os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
    provider.add_span_processor(
        BatchSpanProcessor(OTLPSpanExporter(endpoint=target, insecure=True))
    )
trace.set_tracer_provider(provider)
tracer = trace.get_tracer("distributed-systems-lab")
# ContextVar はリクエストなどの実行コンテキストごとに値を保持する。
# cid は処理を横断してログを関連付ける ID。rpc_calls と deadline は他の処理で使う共有値。
cid = ContextVar("correlation_id", default="")
rpc_calls = ContextVar("rpc_calls", default=None)
deadline = ContextVar("deadline", default=None)
# Prometheus 用の計測値。件数は種類と結果別、処理時間は種類別、キュー件数はキューと状態別。
requests = Counter("lab_operations", "Operations by outcome", ["kind", "outcome"])
latency = Histogram("lab_duration_seconds", "Operation duration", ["kind"])
depth = Gauge("lab_queue_messages", "Approximate queue size", ["queue", "state"])


def carrier() -> dict:
    # 次のサービスに渡すヘッダーを作る。現在の関連付け ID がなければ新しく作る。
    values = {"x-correlation-id": cid.get() or str(uuid4())}
    # 現在のトレース情報もヘッダーに書き込み、呼び出し先とトレースをつなぐ。
    propagate.inject(values)
    return values


@contextmanager
def observe(name: str, kind: str, headers=None, **attributes):
    # with observe(...) で囲んだ処理を計測する。
    # name は処理名、kind は集計上の種類、headers は呼び出し元から受け取った情報。
    # attributes は最後に出力する JSON ログに追加する項目。
    values = headers or {}
    # 受信した ID、現在の ID、新しい ID の順に使う。token は終了時に元の値へ戻すために保持する。
    token = cid.set(values.get("x-correlation-id") or cid.get() or str(uuid4()))
    # ヘッダーが渡された場合は、そこから親トレースの情報を取り出す。
    parent = propagate.extract(values) if headers is not None else None
    # 経過時間の計測には、時刻変更の影響を受けない単調時計を使う。
    start = time.monotonic()
    # この処理を表すスパンを開始し、with の間は現在のスパンとして扱う。
    with tracer.start_as_current_span(name, context=parent) as span:
        span.set_attribute("correlation_id", cid.get())
        outcome, error = "ok", ""
        try:
            # 呼び出し元の with ブロックを実行し、必要なら span を使えるようにする。
            yield span
        except BaseException as exc:
            # 失敗として記録し、例外は握りつぶさず呼び出し元に伝える。
            outcome, error = "error", str(exc) or type(exc).__name__
            raise
        finally:
            # 成功・失敗のどちらでも、所要時間とスパンの識別情報を取得する。
            duration = time.monotonic() - start
            ident = span.get_span_context()
            # 処理件数と所要時間を Prometheus の計測値に反映する。
            requests.labels(kind, outcome).inc()
            latency.labels(kind).observe(duration)
            # 識別 ID、所要時間、エラーなどを 1 行の JSON ログとしてすぐ出力する。
            print(
                json.dumps(
                    dict(
                        service=SERVICE,
                        operation=name,
                        correlation_id=cid.get(),
                        trace_id=format(ident.trace_id, "032x"),
                        span_id=format(ident.span_id, "016x"),
                        duration_ms=round(duration * 1000, 2),
                        error=error,
                        **attributes,
                    )
                ),
                flush=True,
            )
            # この処理の前に使っていた関連付け ID に戻す。
            cid.reset(token)
