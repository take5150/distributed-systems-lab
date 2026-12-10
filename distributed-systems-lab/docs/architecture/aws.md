# ローカル AWS リソース

リージョンは us-east-1。infrastructure/localstack/bootstrap.py が同名のリソースを参照・作成し、設定を反映する。SQS のメッセージ本体を取得せずに、/api/resources が GetQueueAttributes の近似件数を返す。

| 名前 | 型 | 設定と用途 |
|---|---|---|
| dsl-invoices | S3 バケット | バージョニング有効。s3:ObjectCreated:* を file-events に通知 |
| dsl-events | SNS Standard Topic | String 属性 event_type により購読を選ぶ |
| billing | SQS Standard | order.created を受信。Billing が請求書を生成 |
| notification | SQS Standard | 注文状態、請求成功・失敗、在庫引当・解除を受信。請求キューと独立 |
| file-events | SQS Standard | S3 通知の Records を受信。バケット・キー・versionId を参照 |
| lab.fifo | SQS FIFO | グループ単位の順序を検証。ContentBasedDeduplication を有効化 |
| order-results | SQS Standard | 請求結果・引当解除を Order の状態遷移に反映 |
| order-view | SQS Standard | 注文イベントから一覧を投影 |
| inventory-saga | SQS Standard | 請求成功で消費確定、失敗時は choreography の引当を解除 |
| 各キューの -dlq（FIFO は lab-dlq.fifo） | 各キュー専用 DLQ | 通常キューと同じ種別。保持14日 |

7つの通常キューに可視性タイムアウト15秒、ロングポーリング2秒、保持4日、maxReceiveCount 3 を設定する。SNS/S3 用キューポリシーは SourceArn を限定する。再実行で購読や通知設定を重複生成しない。S3 の通知設定とキュー属性はラボの定義が所有する。

## 観察例

```bash
docker compose exec localstack awslocal sns list-subscriptions
docker compose exec localstack awslocal sqs list-queues
docker compose exec localstack awslocal s3api get-bucket-versioning --bucket dsl-invoices
docker compose exec localstack awslocal s3api get-bucket-notification-configuration --bucket dsl-invoices
```

待機件数を確認するだけなら UI の「AWS リソース」を開く。ReceiveMessage を実行するとメッセージは一時不可視になり、受信回数が増える。DeleteMessage は受信時の ReceiptHandle を使う。SNS/S3 の配送を試す自動テストは毎回一意の接頭辞でリソースを作るため、業務用キューの既存メッセージには影響しない。
