import os
from urllib.parse import unquote_plus
import boto3
import grpc
import lab_pb2 as p
import lab_pb2_grpc as rpc
from botocore.config import Config
from botocore.exceptions import ClientError
from infra.client import BUCKET, REGION, client
from shared.events import consume
from shared.rpc import DomainError, enabled, serve
from shared.store import engine, sql
from shared.telemetry import carrier, observe


def params(key, version=""):
    if not key or len(key.encode()) > 1024:
        raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "オブジェクトキーが不正です")
    return {"Bucket": BUCKET, "Key": key, **({"VersionId": version} if version else {})}


def object_call(method, **kwargs):
    try:
        return getattr(client("s3"), method)(**kwargs)
    except ClientError as exc:
        code = exc.response["ResponseMetadata"]["HTTPStatusCode"]
        raise DomainError(
            grpc.StatusCode.NOT_FOUND if code in (404, 405) else grpc.StatusCode.UNAVAILABLE,
            "S3 オブジェクトを操作できません",
        ) from exc


class Files:
    def Head(self, r: p.FileKey, c: grpc.ServicerContext) -> p.FileInfo:
        obj = object_call("head_object", **params(r.key, r.version))
        return p.FileInfo(
            key=r.key,
            version=obj.get("VersionId", ""),
            content_type=obj["ContentType"],
            metadata=obj["Metadata"],
            size=obj["ContentLength"],
        )

    def Put(self, r: p.FileData, c: grpc.ServicerContext) -> p.FileInfo:
        if enabled("s3_failure"):
            raise DomainError(grpc.StatusCode.UNAVAILABLE, "障害注入: S3 Put 失敗")
        if len(r.content) > 8 * 1024 * 1024:
            raise DomainError(grpc.StatusCode.INVALID_ARGUMENT, "最大 8 MiB")
        put = object_call(
            "put_object",
            **params(r.key),
            Body=r.content,
            ContentType=r.content_type or "application/octet-stream",
            Metadata=carrier(),
        )
        return self.Head(p.FileKey(key=r.key, version=put.get("VersionId", "")), c)

    def Get(self, r: p.FileKey, c: grpc.ServicerContext) -> p.FileData:
        obj = object_call("get_object", **params(r.key, r.version))
        with obj["Body"] as stream:
            return p.FileData(key=r.key, content=stream.read(), content_type=obj["ContentType"])

    def Delete(self, r: p.FileKey, c: grpc.ServicerContext) -> p.Empty:
        self.Head(r, c)
        object_call("delete_object", **params(r.key, r.version))
        return p.Empty()

    def List(self, r: p.Empty, c: grpc.ServicerContext) -> p.Files:
        items = []
        for page in client("s3").get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
            for obj in page.get("Contents", []):
                items.append(p.FileInfo(key=obj["Key"], size=obj["Size"]))
        return p.Files(items=items)

    def Sign(self, r: p.FileKey, c: grpc.ServicerContext) -> p.Key:
        self.Head(r, c)
        # 署名には Host が含まれる。ブラウザが使う localhost で署名する。
        signer = boto3.client(
            "s3",
            region_name=REGION,
            endpoint_url=f"http://127.0.0.1:{int(os.environ['AWS_PUBLIC_PORT'])}",
            aws_access_key_id="test",
            aws_secret_access_key="test",
            config=Config(signature_version="s3v4"),
        )
        return p.Key(
            id=signer.generate_presigned_url(
                "get_object", Params=params(r.key, r.version), ExpiresIn=300
            )
        )

    def History(self, r: p.Empty, c: grpc.ServicerContext) -> p.FileEvents:
        with engine().connect() as db:
            return p.FileEvents(
                items=[
                    p.FileEvent(**row)
                    for row in sql(
                        db, "SELECT key,version,event FROM file_events ORDER BY recorded_at DESC"
                    ).mappings()
                ]
            )


def record_events(message):
    # S3 の作成通知を file-events キューから受け取る。オブジェクト本体は S3 にあり、
    # File DB にはキー・バージョン・イベント名を履歴として保存する。
    for item in message.get("Records", []):
        obj = item["s3"]["object"]
        key, version = unquote_plus(obj["key"]), obj.get("versionId", "")
        identity = "|".join([key, version, item["eventName"], obj.get("sequencer", "")])
        try:
            metadata = client("s3").head_object(**params(key, version))["Metadata"]
        except ClientError as exc:
            if exc.response["ResponseMetadata"]["HTTPStatusCode"] not in (404, 405):
                raise
            metadata = {}
        with (
            observe("S3 notification", "file", metadata, event_id=identity),
            engine().begin() as db,
        ):
            sql(
                db,
                "INSERT INTO file_events(identity,key,version,event) VALUES(:id,:key,:version,:event) ON CONFLICT DO NOTHING",
                id=identity,
                key=key,
                version=version,
                event=item["eventName"],
            )


if __name__ == "__main__":
    serve(
        rpc.add_FileServiceServicer_to_server,
        Files(),
        ["paused", "s3_failure", "processing_failure"],
        lambda: consume("file-events", record_events),
    )
