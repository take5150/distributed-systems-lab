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

SERVICE = os.getenv("SERVICE", "api-gateway")
provider = TracerProvider(resource=Resource.create({"service.name": SERVICE}))
if target := os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
    provider.add_span_processor(
        BatchSpanProcessor(OTLPSpanExporter(endpoint=target, insecure=True))
    )
trace.set_tracer_provider(provider)
tracer = trace.get_tracer("distributed-systems-lab")
cid = ContextVar("correlation_id", default="")
rpc_calls = ContextVar("rpc_calls", default=None)
deadline = ContextVar("deadline", default=None)
requests = Counter("lab_operations", "Operations by outcome", ["kind", "outcome"])
latency = Histogram("lab_duration_seconds", "Operation duration", ["kind"])
depth = Gauge("lab_queue_messages", "Approximate queue size", ["queue", "state"])


def carrier() -> dict:
    values = {"x-correlation-id": cid.get() or str(uuid4())}
    propagate.inject(values)
    return values


@contextmanager
def observe(name: str, kind: str, headers=None, **attributes):
    values = headers or {}
    token = cid.set(values.get("x-correlation-id") or cid.get() or str(uuid4()))
    parent = propagate.extract(values) if headers is not None else None
    start = time.monotonic()
    with tracer.start_as_current_span(name, context=parent) as span:
        span.set_attribute("correlation_id", cid.get())
        outcome, error = "ok", ""
        try:
            yield span
        except BaseException as exc:
            outcome, error = "error", str(exc) or type(exc).__name__
            raise
        finally:
            duration = time.monotonic() - start
            ident = span.get_span_context()
            requests.labels(kind, outcome).inc()
            latency.labels(kind).observe(duration)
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
            cid.reset(token)
