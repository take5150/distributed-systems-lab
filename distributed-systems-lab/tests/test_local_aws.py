"""実際に起動中の LocalStack にテスト専用リソースを作り、SDK で配送を確かめる。"""

import json
import time
from uuid import uuid4

from infra.bootstrap import configure
from infra.client import BUCKET, QUEUES, TOPIC, client


def receive(url: str, matches) -> dict:
    sqs = client("sqs")
    limit = time.monotonic() + 10
    while time.monotonic() < limit:
        for msg in sqs.receive_message(QueueUrl=url, WaitTimeSeconds=1, MaxNumberOfMessages=10).get(
            "Messages", []
        ):
            sqs.delete_message(QueueUrl=url, ReceiptHandle=msg["ReceiptHandle"])
            body = json.loads(msg["Body"])
            if matches(body):
                return body
    raise AssertionError("期待するメッセージが届きませんでした")


def test_provision_twice_fanout_filter_and_file_event():
    prefix = "test-" + uuid4().hex[:10] + "-"
    s3, sqs, sns = client("s3"), client("sqs"), client("sns")
    bucket = prefix + BUCKET
    # prefix はテストごとに変え、学習中のキューを受信しない。
    topic = sns.create_topic(Name=prefix + TOPIC)["TopicArn"]
    try:
        configure(prefix)
        configure(prefix)
        subs = sns.list_subscriptions_by_topic(TopicArn=topic)["Subscriptions"]
        assert len(subs) == 5
        urls = {name: sqs.get_queue_url(QueueName=prefix + name)["QueueUrl"] for name in QUEUES}
        assert len(sqs.list_queues(QueueNamePrefix=prefix)["QueueUrls"]) == 2 * len(QUEUES)
        for kind in ("order.created", "billing.completed"):
            sns.publish(
                TopicArn=topic,
                Message=json.dumps({"type": kind}),
                MessageAttributes={
                    "event_type": {"DataType": "String", "StringValue": kind},
                },
            )
            assert receive(urls["notification"], lambda body: body.get("type") == kind)
        assert receive(urls["billing"], lambda body: body.get("type") == "order.created")
        assert not sqs.receive_message(QueueUrl=urls["billing"], WaitTimeSeconds=1).get("Messages")
        attrs = sqs.get_queue_attributes(
            QueueUrl=urls["billing"], AttributeNames=["RedrivePolicy"]
        )["Attributes"]
        assert json.loads(attrs["RedrivePolicy"])["deadLetterTargetArn"].endswith(
            prefix + "billing-dlq"
        )
        assert s3.get_bucket_versioning(Bucket=bucket)["Status"] == "Enabled"
        written = s3.put_object(Bucket=bucket, Key="example.csv", Body=b"sku,stock\n")
        assert written["VersionId"]
        message = receive(urls["file-events"], lambda body: bool(body.get("Records")))
        assert message["Records"][0]["s3"]["object"]["key"] == "example.csv"
    finally:
        sns.delete_topic(TopicArn=topic)
        for url in sqs.list_queues(QueueNamePrefix=prefix).get("QueueUrls", []):
            sqs.delete_queue(QueueUrl=url)
        if bucket in [b["Name"] for b in s3.list_buckets()["Buckets"]]:
            for version in s3.list_object_versions(Bucket=bucket).get("Versions", []):
                s3.delete_object(Bucket=bucket, Key=version["Key"], VersionId=version["VersionId"])
            s3.delete_bucket(Bucket=bucket)
