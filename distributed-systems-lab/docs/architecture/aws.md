# ローカル AWS リソース

## イベント別のメッセージ配送図

[![発行元・処理・イベントごとの SNS、SQS と消費者の対応図](message-routes.svg)](message-routes.svg)

各行を左から右に読む。● の列の上部に SQS キュー名、その下に消費するサービスと処理を示す。行の並びは発生順を表さない。SNS は `event_type` が購読条件に合うすべてのキューに独立して配送する。

- **注文受付**　Order が `order.created` を発行すると、`billing` で Billing が請求を開始し、`order-view` で Order が一覧を更新し、`notification` で Notification が履歴を保存する。手動投影の演習では Order は受信記録を保存し、一覧の更新は操作を待つ。
- **請求成功**　Billing の `billing.completed` を受け、Order は `order-results` で注文を完了し、Inventory は `inventory-saga` で引当を消費済みにする。Order が続けて発行する `order.completed` が一覧更新のきっかけになる。
- **請求失敗**　`billing.failed` の配送先は成功時と同じ。既定の orchestration では Order が gRPC で Inventory に解除を依頼する。choreography では Inventory が自ら解除し、Order は `inventory.released` を `order-results` で受けて補償を完了する。
- **商品登録・更新・削除**　`inventory.changed` と `inventory.deleted` は SNS に発行されるが、現在の購読条件に一致するキューはない。

下段は S3 の直接通知、FIFO 演習、受信失敗が続いた場合の退避と手動再送を示す。演習用 API では `lab.fifo` 以外のキューも指定して直接送受信できる。

[リソース名](../../infrastructure/localstack/client.py) ・ [購読条件と S3 通知設定](../../infrastructure/localstack/bootstrap.py) ・ [発行と受信の共通処理](../../shared/events.py)

## リソース一覧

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
