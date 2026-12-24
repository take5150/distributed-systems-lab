from collections import Counter
import json
import logging
from importlib.metadata import distribution
import re
import time
from uuid import uuid4

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import FastAPI, Request
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
import grpc
import lab_pb2 as p
from shared import telemetry as tel
from shared.rpc import invoke, SERVICES


from infra.client import BUCKET, TOPIC, client
from .catalog import router
from .stats import http_stats
from .business import router as business
from .graph import graphql
from .experiments import router as experiments
from .comparisons import router as comparisons

app = FastAPI(title="Distributed Systems Lab", version="1.0.0", docs_url=None, redoc_url=None)
# Django の urls.py で include() するのに近い。ここで各モジュールの HTTP ルートを FastAPI に登録する。
# GraphQL は /graphql に登録し、リクエスト内の Query や Mutation に応じて処理を選ぶ。
app.include_router(router)
app.include_router(business)
app.include_router(experiments)
app.include_router(comparisons)
app.include_router(graphql, prefix="/graphql")


@app.get("/metrics", include_in_schema=False)
def metrics():
    from fastapi.responses import Response
    from prometheus_client import generate_latest, CONTENT_TYPE_LATEST

    try:
        resources()
    except (ClientError, BotoCoreError):
        pass
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


app.mount(
    "/swagger-assets",
    StaticFiles(directory=distribution("swagger-ui-py").locate_file("swagger_ui/static")),
    name="swagger-assets",
)
log = logging.getLogger("uvicorn.error")


@app.get("/docs", include_in_schema=False)
def swagger():
    return get_swagger_ui_html(
        openapi_url="/openapi.json",
        title="Distributed Systems Lab · REST",
        swagger_js_url="/swagger-assets/swagger-ui-bundle.js",
        swagger_css_url="/swagger-assets/swagger-ui.css",
        swagger_favicon_url="/swagger-assets/favicon-32x32.png",
        swagger_ui_parameters={"validatorUrl": None},
    )


@app.middleware("http")
async def observe_http(request: Request, call_next):
    incoming = request.headers.get("X-Correlation-ID", "")
    cid = incoming if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", incoming) else str(uuid4())
    request.state.started = time.monotonic()
    headers = dict(request.headers)
    headers["x-correlation-id"] = cid
    with tel.observe(request.method + " " + request.url.path, "http", headers) as span:
        calls = []
        token = tel.rpc_calls.set(calls)
        try:
            response = await call_next(request)
        finally:
            tel.rpc_calls.reset(token)
        response.headers["X-RPC-Counts"] = json.dumps(Counter(calls))
        response.headers["X-Trace-ID"] = format(span.get_span_context().trace_id, "032x")
        response.headers["X-Correlation-ID"] = cid
        span.set_attribute("http.response.status_code", response.status_code)
        seconds = time.monotonic() - request.state.started
        response.headers["Server-Timing"] = f"bff;dur={seconds * 1000:.3f}"
        http_stats.add(response.status_code, seconds)
        return response


@app.exception_handler(grpc.RpcError)
async def rpc_error(request, exc):
    code = {
        grpc.StatusCode.NOT_FOUND: 404,
        grpc.StatusCode.INVALID_ARGUMENT: 422,
        grpc.StatusCode.FAILED_PRECONDITION: 409,
        grpc.StatusCode.ALREADY_EXISTS: 409,
        grpc.StatusCode.DEADLINE_EXCEEDED: 504,
        grpc.StatusCode.UNAVAILABLE: 503,
    }.get(exc.code(), 502)
    return JSONResponse({"detail": exc.details(), "grpc_code": exc.code().name}, status_code=code)


@app.exception_handler(BotoCoreError)
@app.exception_handler(ClientError)
async def dependency_error(request: Request, exc: Exception):
    log.warning("dependency_error %s %s", request.url.path, type(exc).__name__)
    return JSONResponse(
        status_code=503, content={"detail": "依存サービスへの接続または操作に失敗しました"}
    )


@app.get("/api/health/live", tags=["稼働状況"])
def live():
    return {"status": "up"}


@app.get("/api/health/ready", tags=["稼働状況"], responses={503: {"description": "依存先が未準備"}})
def ready():
    checks = {}
    for service in SERVICES:
        try:
            invoke(service, "Health", p.Empty(), control=True, timeout=0.6)
            checks[service] = "up"
        except grpc.RpcError:
            checks[service] = "down"
    probes = {
        "s3": lambda: client("s3").head_bucket(Bucket=BUCKET),
        "sqs": lambda: client("sqs").get_queue_url(QueueName="billing"),
        "sns": lambda: client("sns").list_topics(),
    }
    for name, probe in probes.items():
        try:
            probe()
            checks[name] = "up"
        except (BotoCoreError, ClientError):
            checks[name] = "down"
    ok = all(value == "up" for value in checks.values())
    return JSONResponse(
        {"status": "ready" if ok else "degraded", "checks": checks}, status_code=200 if ok else 503
    )


@app.get("/api/resources", tags=["ローカル AWS"])
def resources():
    sqs = client("sqs")
    queues = []
    for url in sqs.list_queues().get("QueueUrls", []):
        attrs = sqs.get_queue_attributes(
            QueueUrl=url,
            AttributeNames=[
                "ApproximateNumberOfMessages",
                "ApproximateNumberOfMessagesNotVisible",
            ],
        )["Attributes"]
        queues.append(
            {
                "name": url.rsplit("/", 1)[-1],
                "available": int(attrs["ApproximateNumberOfMessages"]),
                "in_flight": int(attrs["ApproximateNumberOfMessagesNotVisible"]),
            }
        )
    for q in queues:
        for state in ("available", "in_flight"):
            tel.depth.labels(q["name"], state).set(q[state])
    return {
        "http": http_stats.snapshot(),
        "buckets": sorted(bucket["Name"] for bucket in client("s3").list_buckets()["Buckets"]),
        "topics": sorted(
            topic["TopicArn"].split(":")[-1] for topic in client("sns").list_topics()["Topics"]
        ),
        "queues": sorted(queues, key=lambda item: item["name"]),
    }


@app.get("/api/resources/subscriptions", tags=["ローカル AWS"])
def subscriptions():
    sns = client("sns")
    arn = f"arn:aws:sns:us-east-1:000000000000:{TOPIC}"
    items = []
    for page in sns.get_paginator("list_subscriptions_by_topic").paginate(TopicArn=arn):
        for subscription in page["Subscriptions"]:
            subscription_arn = subscription["SubscriptionArn"]
            if subscription_arn in ("PendingConfirmation", "Deleted"):
                continue
            attrs = sns.get_subscription_attributes(SubscriptionArn=subscription_arn)["Attributes"]
            items.append({
                "endpoint": subscription["Endpoint"],
                "filter": json.loads(attrs.get("FilterPolicy", "{}")),
            })
    return items
