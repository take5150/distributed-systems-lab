import time
from concurrent import futures
from contextlib import contextmanager
from functools import lru_cache

import grpc
import lab_pb2 as p
import lab_pb2_grpc as rpc
from google.protobuf.json_format import MessageToDict
from prometheus_client import start_http_server
from sqlalchemy.exc import SQLAlchemyError
from shared import telemetry as tel
from shared.store import engine, sql

PORT = 50051
SERVICES = {
    "inventory": rpc.InventoryStub,
    "order": rpc.OrderServiceStub,
    "billing": rpc.BillingStub,
    "file": rpc.FileServiceStub,
    "notification": rpc.NotificationStub,
}
OPTIONS = [
    ("grpc.max_receive_message_length", 12 * 1024 * 1024),
    ("grpc.max_send_message_length", 12 * 1024 * 1024),
]


@lru_cache
def channel(name: str):
    if name not in SERVICES:
        raise ValueError(name)
    return grpc.insecure_channel(f"{name}-service:{PORT}", options=OPTIONS)


def invoke(name, method, request, *, timeout=4, control=False):
    # Stub は proto から生成されたクライアント。サービス名から接続先と Stub を選び、
    # method で指定した RPC を実行する。呼び出し元の期限がある場合は残り時間を引き継ぐ。
    stub = (rpc.ControlStub if control else SERVICES[name])(channel(name))
    limit = tel.deadline.get()
    if limit:
        timeout = max(0.001, min(timeout, limit - time.monotonic()))
    calls = tel.rpc_calls.get()
    if calls is not None:
        calls.append(name)
    with tel.observe(f"{name}/{method}", "client"):
        return getattr(stub, method)(
            request, metadata=tuple(tel.carrier().items()), timeout=timeout
        )


# gRPC 応答は Protobuf オブジェクトなので、FastAPI や GraphQL が扱える辞書へ変換する。
def record(message):
    return MessageToDict(
        message, preserving_proto_field_name=True, always_print_fields_with_no_presence=True
    )


class DomainError(Exception):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


class ObserveRPC(grpc.ServerInterceptor):
    def intercept_service(self, continuation, details):
        handler = continuation(details)
        if handler is None:
            return None

        @contextmanager
        def observed(context):
            with tel.observe(details.method, "server", dict(context.invocation_metadata())):
                remaining = context.time_remaining()
                token = tel.deadline.set(
                    time.monotonic() + remaining if remaining is not None else None
                )
                try:
                    yield
                except DomainError as exc:
                    context.abort(exc.code, str(exc))
                except grpc.RpcError as exc:
                    context.abort(exc.code(), exc.details())
                except SQLAlchemyError:
                    context.abort(
                        grpc.StatusCode.UNAVAILABLE, "データベースへの接続または更新に失敗"
                    )
                finally:
                    tel.deadline.reset(token)

        shape = (
            ("stream" if handler.request_streaming else "unary")
            + "_"
            + ("stream" if handler.response_streaming else "unary")
        )
        original = getattr(handler, shape)

        def single_response(request, context):
            with observed(context):
                return original(request, context)

        def response_stream(request, context):
            with observed(context):
                yield from original(request, context)

        return getattr(grpc, shape + "_rpc_method_handler")(
            response_stream if handler.response_streaming else single_response,
            request_deserializer=handler.request_deserializer,
            response_serializer=handler.response_serializer,
        )


class Control:
    def __init__(self, flags):
        self.flags = flags

    def Health(self, request, context):
        with engine().connect() as db:
            sql(db, "SELECT 1")
        return p.Key(id=tel.SERVICE)

    def Status(self, request, context):
        with engine().connect() as db:
            saved = dict(sql(db, "SELECT name,enabled FROM switches").all())
        return p.Settings(flags={k: saved.get(k, False) for k in self.flags})

    def Configure(self, request, context):
        if request.name not in self.flags:
            raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "未対応のスイッチ")
        with engine().begin() as db:
            sql(
                db,
                """INSERT INTO switches VALUES(:name,:enabled) ON CONFLICT(name)
                    DO UPDATE SET enabled=excluded.enabled""",
                name=request.name,
                enabled=request.enabled,
            )
        return self.Status(request, context)


def enabled(name: str, db=None) -> bool:
    if db is None:
        with engine().connect() as conn:
            return enabled(name, conn)
    return bool(sql(db, "SELECT enabled FROM switches WHERE name=:name", name=name).scalar())


def serve(register, service, flags=(), start_workers=lambda: None):
    # Django の URL 登録に相当する部分。proto から生成された register が各 RPC を
    # service のメソッドに結び付ける。例えば Inventory.Reserve は Inventory クラスの Reserve に届く。
    server = grpc.server(
        futures.ThreadPoolExecutor(max_workers=24), interceptors=[ObserveRPC()], options=OPTIONS
    )
    register(service, server)
    rpc.add_ControlServicer_to_server(Control(flags), server)
    start_http_server(9100)
    server.add_insecure_port("[::]:50051")
    server.start()
    start_workers()
    server.wait_for_termination()
