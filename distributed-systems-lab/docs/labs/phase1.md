# Phase 1 実験ノート

## 1. 登録要求を DB の行まで追う

1. make up、make health を実行する。5つの業務サービスと s3、sqs、sns が up であることを確認する。
2. ブラウザで開発者ツールの Network を開き、商品台帳から SKU「LAB-HTTP」、商品名「通信ノート」、在庫数「3」を登録する。POST の JSON、201、Location、X-Correlation-ID、その直後の GET を確認する。
3. 以下で DB の行と所要時間を照合する。相関 ID でもログを検索できる。
4. Swagger UI で同じ SKU を POST すると 409。在庫に負数を指定すると 422。DB の件数と元の値を再確認する。PATCH で stock を 0 にしてから DELETE すると 204、次の GET は 404 になる。

```bash
docker compose exec postgres psql -U catalog_app -d catalog -c "SELECT sku,name,stock FROM products ORDER BY sku"
docker compose logs --tail=30 api-gateway
```

読解順は frontend/src/main.tsx の Catalog → app/catalog.py の create_product → Inventory の Create と catalog_schema.py の Product → migrations/versions/0001_products.py。POST の事前検索だけでは同時登録が競合する。ON CONFLICT と ALREADY_EXISTS を HTTP 409 に写す箇所に注目する。

## 2. プロセスの応答と依存先の応答を区別する

DB 停止中も BFF の Python プロセスは応答する。readiness の5つの業務サービスが down になり、商品取得は 503 になる。元に戻した後の一覧に商品が残っていることを確認する。

```bash
docker compose stop postgres
curl -i http://127.0.0.1:18080/api/health/live
curl -i http://127.0.0.1:18080/api/health/ready
curl -i http://127.0.0.1:18080/api/products
docker compose start postgres
make health
```

AWS は稼働を続けるため SQS/S3 のデータに変化はない。画面の「状態を更新」で依存先ごとの違いを確認する。SELECT と SDK の照会は app/main.py の ready を参照する。

## 3. SNS の購読と S3 イベントを実配送で確かめる

```bash
make init
docker compose exec localstack awslocal sns list-subscriptions
docker compose exec -T api-gateway python -m pytest -q tests/test_local_aws.py
```

テストは隔離したバケット・トピック・キューを作り、初期化を2回実行する。同じトピックに購読5件、キュー14本が残る。order.created は billing と notification の両方に届き、billing.completed は notification、order-results、inventory-saga に届く。ファイル保存ではオブジェクトのバージョンと SQS に届くキーを照合する。終了時にテストのリソースを削除する。継続観察には docker compose logs -f localstack を併用する。商品を登録するだけで注文や請求のイベントは発生しない。

## 4. FIFO の受信と可視性を観察する

以下のシェルではホストから実 AWS CLI を起動せず、LocalStack コンテナの awslocal を使う。

```bash
labaws() { docker compose exec -T localstack awslocal "$@"; }
Q=$(labaws sqs get-queue-url --queue-name lab.fifo --query QueueUrl --output text)
labaws sqs send-message --queue-url "$Q" --message-body "visibility-$(date +%s)" --message-group-id demo
labaws sqs get-queue-attributes --queue-url "$Q" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
labaws sqs receive-message --queue-url "$Q" --visibility-timeout 15 --attribute-names ApproximateReceiveCount
```

最初の属性照会後もメッセージは受信可能。ReceiveMessage 後は処理中件数が増え、削除がなければ15秒後に再び見える。もう一度受信して新しい ReceiptHandle を使い、下記で削除する。FIFO の同一グループは先頭が不可視の間、後続の配信を待つ。通常キューの per-message DelaySeconds は Phase 4 で比較する。

```bash
HANDLE=$(labaws sqs receive-message --queue-url "$Q" --query 'Messages[0].ReceiptHandle' --output text)
labaws sqs delete-message --queue-url "$Q" --receipt-handle "$HANDLE"
```

## トラブルシューティング

| 症状 | 切り分けと復旧 |
|---|---|
| ホストポートを割り当てられない | docker compose ps と ss -ltn を確認。.env.example を .env にコピーし WEB_PORT / API_PORT / AWS_PORT の競合箇所を変更して make up。コンテナ内ポートは固定 |
| aws-init が Exited | docker compose ps -a で終了コードを確認。0 は正常。その他は docker compose logs aws-init localstack を確認し make init、make up |
| LocalStack 再起動後に 503 | make init で定義を復元し make health。AWS の以前のメッセージ・オブジェクトは揮発する |
| DB の初期設定を変えたが反映されない | init SQL は空の pgdata で初回のみ実行。既存データには追加 migration を使う。教材を初期状態に戻す場合だけ make reset |
| 画面の情報が古い | 稼働状況とリソース画面は手動照会。「状態を更新」で取り直す。SQS 件数は近似値 |
| Docker に接続できない | WSL2 統合または Ubuntu 側 Docker デーモンの起動と docker info を確認 |
| 最初のビルドで取得エラー | Docker Hub、PyPI、npm への到達性を確認。依存取得は初回ビルド時、アプリの通信はローカル |
