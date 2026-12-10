"""SDK はホストの認証情報を探索せず、明示したローカル接続先だけを使う。"""

import os
from functools import lru_cache
from urllib.parse import urlsplit

import boto3
from botocore.config import Config

BUCKET = "dsl-invoices"
TOPIC = "dsl-events"
QUEUES = [
    "billing",
    "notification",
    "file-events",
    "lab.fifo",
    "inventory-saga",
    "order-results",
    "order-view",
]
REGION = "us-east-1"


def endpoint() -> str:
    value = os.environ["AWS_ENDPOINT_URL"]
    url = urlsplit(value)
    if (
        url.scheme != "http"
        or url.hostname not in {"localstack", "localhost", "127.0.0.1", "moto"}
        or url.username
        or url.password
        or url.path not in ("", "/")
        or url.query
        or url.fragment
    ):
        raise ValueError("AWS_ENDPOINT_URL にはローカルのエミュレーターを指定してください")
    return value


@lru_cache
def client(service: str):
    return boto3.client(
        service,
        endpoint_url=endpoint(),
        region_name=REGION,
        aws_access_key_id="test",
        aws_secret_access_key="test",
        config=Config(
            connect_timeout=1,
            read_timeout=2,
            retries={"total_max_attempts": 1},
            proxies={},
            s3={"addressing_style": "path"},
        ),
    )
