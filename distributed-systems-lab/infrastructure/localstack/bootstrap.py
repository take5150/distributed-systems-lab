"""同名のリソースを再利用し、演習で変更した属性を既定値に戻す。"""

import json

from botocore.exceptions import ClientError

from .client import BUCKET, QUEUES, TOPIC, client


def queue(name: str) -> tuple[str, str]:
    sqs = client("sqs")
    try:
        url = sqs.get_queue_url(QueueName=name)["QueueUrl"]
    except sqs.exceptions.QueueDoesNotExist:
        options = {"FifoQueue": "true"} if name.endswith(".fifo") else {}
        url = sqs.create_queue(QueueName=name, Attributes=options)["QueueUrl"]
    arn = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=["QueueArn"])["Attributes"][
        "QueueArn"
    ]
    return url, arn


def configure(prefix: str = "") -> None:
    bucket = prefix + BUCKET
    s3, sqs, sns = client("s3"), client("sqs"), client("sns")
    try:
        s3.head_bucket(Bucket=bucket)
    except ClientError as exc:
        if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 404:
            raise
        s3.create_bucket(Bucket=bucket)
    s3.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    topic = sns.create_topic(Name=prefix + TOPIC)["TopicArn"]
    for name in QUEUES:
        fifo = name.endswith(".fifo")
        dlq = name.removesuffix(".fifo") + "-dlq" + (".fifo" if fifo else "")
        dead_url, dead_arn = queue(prefix + dlq)
        sqs.set_queue_attributes(
            QueueUrl=dead_url, Attributes={"MessageRetentionPeriod": "1209600"}
        )
        url, arn = queue(prefix + name)
        attributes = {
            "VisibilityTimeout": "15",
            "ReceiveMessageWaitTimeSeconds": "2",
            "MessageRetentionPeriod": "345600",
            "RedrivePolicy": json.dumps({"deadLetterTargetArn": dead_arn, "maxReceiveCount": 3}),
        }
        if fifo:
            attributes["ContentBasedDeduplication"] = "true"
        else:
            file_queue = name == "file-events"
            source = f"arn:aws:s3:::{bucket}" if file_queue else topic
            attributes["Policy"] = json.dumps(
                {
                    "Version": "2012-10-17",
                    "Statement": [
                        {
                            "Effect": "Allow",
                            "Principal": {
                                "Service": "s3.amazonaws.com" if file_queue else "sns.amazonaws.com"
                            },
                            "Action": "sqs:SendMessage",
                            "Resource": arn,
                            "Condition": {"ArnEquals": {"aws:SourceArn": source}},
                        }
                    ],
                }
            )
        sqs.set_queue_attributes(QueueUrl=url, Attributes=attributes)
        # ファイル履歴は S3 の作成通知を直接 SQS に送る。注文や請求のイベントは下の SNS 購読を通る。
        if name == "file-events":
            s3.put_bucket_notification_configuration(
                Bucket=bucket,
                NotificationConfiguration={
                    "QueueConfigurations": [
                        {"Id": "file-created", "QueueArn": arn, "Events": ["s3:ObjectCreated:*"]}
                    ]
                },
            )
        elif not fifo:
            sub = sns.subscribe(TopicArn=topic, Protocol="sqs", Endpoint=arn)["SubscriptionArn"]
            order_types = [
                "order.created",
                "order.billing",
                "order.cancelling",
                "order.cancelled",
                "order.completed",
                "order.compensating",
                "order.compensated",
                "order.rejected",
            ]
            # SNS は event_type の購読フィルターで配送先を選ぶ。order.created は請求・通知・投影へ個別に届き、
            # billing.completed は注文の完了・在庫の確定・通知をそれぞれ起動する。各キューの Worker は独立して進む。
            types = {
                "billing": ["order.created"],
                "inventory-saga": ["billing.failed", "billing.completed"],
                "order-results": ["billing.completed", "billing.failed", "inventory.released"],
                "order-view": order_types,
                "notification": order_types
                + [
                    "billing.completed",
                    "billing.failed",
                    "inventory.reserved",
                    "inventory.released",
                ],
            }[name]
            for key, value in {
                "FilterPolicy": json.dumps({"event_type": types}),
                "RawMessageDelivery": "true",
            }.items():
                sns.set_subscription_attributes(
                    SubscriptionArn=sub, AttributeName=key, AttributeValue=value
                )


if __name__ == "__main__":
    configure()
    print("S3・SNS・SQS の初期化が完了しました", flush=True)
