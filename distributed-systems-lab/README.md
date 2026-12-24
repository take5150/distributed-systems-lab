# Distributed Systems Lab

注文を在庫引当・非同期請求・ファイル生成・通知まで追跡する学習用アプリケーション。各サービスを停止して、同期呼出の失敗と非同期キューの滞留を比較できる。

## 複数ホストで起動する（Kubernetes）

[複数ホストの起動・検証ガイド](docs/labs/multi-host.md) に沿って、別々の Linux マシンや VM に K3s を構築し、同じラボを配備できる。Order と Inventory の gRPC がノードをまたぎ、2 つの Billing Pod が別々のノードから同じ SQS キューを処理する。手元の PC 1 台では kind の 2 ワーカー構成で試せる。

## 単一ホストで起動する（Docker Compose）

Windows 11 の WSL2 Ubuntu から実行する。Docker Engine と Compose が必要。WSL2 Ubuntu 24.04 と Compose v5.8.0 で動作確認した。障害テスト用の Compose 上書きファイルは !override / !reset を使用する。初回ビルドは Docker Hub、PyPI、npm に接続する。アプリの業務通信はローカルで完結する。

```bash
cd distributed-systems-lab
docker compose up -d --build
make health
make seed
```

1. [ダッシュボード](http://127.0.0.1:5173) の「注文・請求・通知」を開き、サンプル商品を1点注文する。
2. 注文一覧の状態が completed になったら、「ファイル管理」で請求 PDF と CSV を取得する。ブラウザの開発者ツールでは HTTP と WebSocket、[Swagger UI](http://127.0.0.1:5173/docs) では REST の入力・応答を確認できる。
3. 請求の非同期性を観察するには「障害検証」で billing の Worker を一時停止して、別の注文を登録する。「AWS リソース」で billing キューの滞留を確認し、Worker を再開する。

BFF の公開ポートはホストの既存サービスと共存できる 18080。React は5173、LocalStack は4566。変更は .env.example を .env にコピーし WEB_PORT / API_PORT / AWS_PORT を指定する。各業務サービスの gRPC は localhost の 50151〜50155。PostgreSQL は `127.0.0.1:15432` で接続できる。[OpenAPI 定義](http://127.0.0.1:18080/openapi.json) ・ [Readiness](http://127.0.0.1:18080/api/health/ready)

## DBeaver でサービスの DB を見る

`docker compose up -d` でラボを起動すると、Compose が `compose.override.yaml` を自動で読み込み、PostgreSQL をホストのループバックに公開する。公開設定の変更時には PostgreSQL コンテナが再作成され、既存のデータは `pgdata` ボリュームに残る。PostgreSQL だけを起動し、ヘルスチェックの成功を待つ場合は次を実行する。

```bash
docker compose up -d --wait postgres
```

DBeaver で「新しいデータベース接続」から PostgreSQL を選択し、ホスト `127.0.0.1`、ポート `15432` を指定する。各 DB に対して個別に接続を作る。ポートが使用中なら `.env` の `DB_INSPECT_PORT` に空いているポートを指定する。

| サービス | データベース | ユーザー | ローカル用パスワード | 観察できるテーブル |
|---|---|---|---|---|
| Inventory | `catalog` | `catalog_app` | `catalog_local` | `products`、`reservations` |
| Order | `orders` | `orders_app` | `orders_local` | `orders`、`outbox`、`projection_inbox`、`order_view` |
| Billing | `billing` | `billing_app` | `billing_local` | `invoices`、`outbox` |
| File | `files` | `files_app` | `files_local` | `file_events` |
| Notification | `notifications` | `notifications_app` | `notifications_local` | `notices` |

接続後は `public` スキーマの `Tables` を開く。注文 ID は `orders.id`、`reservations.order_id`、`invoices.order_id`、`notices.order_id` で照合できる。`file_events` は請求一覧の PDF・CSV キーで照合する。各接続はサービスの業務ロールを使うので、観察には SELECT を使うか、DBeaver の接続を読み取り専用に設定する。

ポート公開を解除するには `docker compose -f compose.yaml up -d --wait postgres` を実行する。次回 `-f` を省略して起動すると、公開設定が再び適用される。

## 注文を動かしながら設計を読む

[システム全体図](http://127.0.0.1:5173/#flow) の「シナリオ別」で「正常系を見る」→「連続再生」を選ぶと、注文受付から請求完了までをサンプルで追える。青い SQS キューや関数を選ぶと一時停止し、処理先を強調する。「JSON と照合」でメッセージ本文と DB の変更を確認できる。サンプルの再生は実際の注文やデータの更新を行わない。

「シナリオ」欄の末尾にある「比較①」〜「比較⑤」では、応答消失、水平分散、順序逆転、障害の連鎖、契約変更を再生できる。図の下に各時点の結果が残る。水平分散の時間は1件250 msで均等に分担した場合の理論値。「分散処理の比較で実験する」から実測画面へ移動できる。

「請求失敗と引当解除」では同じ場面で補償方式を切り替えられる。「CQRS」では原本と一覧の版、「GraphQL」ではリゾルバーが呼ぶ関数と、同じ 3 注文を取得する際の RPC 回数に注目する。

[イベント別のメッセージ配送図](docs/architecture/message-routes.svg) で、発行元から SNS、SQS、消費者までを横に追える。[配送の読み方と請求失敗時の分岐](docs/architecture/aws.md#イベント別のメッセージ配送図) も参照。

[ダッシュボード](http://127.0.0.1:5173) の「設計パターン演習」を開く。構成図で BFF から在庫引当までの同期経路と、SNS/SQS から各 Worker への非同期経路を確認する。図の各ボタンから、コミット境界とメッセージを扱う処理を行番号付きのソースで読める。

商品を選んで「演習注文を作成」を押す。通常の注文と同じく在庫を1点引き当て、請求・ファイル生成・通知まで実行する。演習注文は読取モデルへの反映だけを手動で進める。

1. 書込モデルが `completed · v3`、読取モデルが「未反映」の時点で、Outbox と通知の `order.created` を開き、イベント ID を照合する。
2. 「v1 を反映」→「v3 を反映」→「v1 を反映」の順で押す。「実装を読む」の「CQRS」→ `apply_projection` で、最後の操作で版が戻らない理由を確かめる。
3. [演習の手順と読みどころ](docs/labs/runbook.md#設計パターン演習) に沿って、注文受付から非同期処理、障害時の補償までを追う。

## 分散処理の比較

[分散処理の比較](http://127.0.0.1:5173/#compare) で応答消失、Consumer の水平分散、イベントの順序逆転、障害の連鎖、契約変更を実行できる。最初は「応答消失」で、再試行時の注文 ID が請求件数にどう影響するか確認する。

注文を使う実験は専用商品と注文履歴を残す。「障害の連鎖」は他の注文も約5秒間遮断することがある。[実験ごとの手順と期待結果](docs/labs/runbook.md#分散処理の比較)

## コマンド

| コマンド | 動作 |
|---|---|
| make up / make down | ビルド起動 / このラボのコンテナを停止・削除 |
| make health / make logs | 依存先ごとの応答とコンテナ状態 / ログ追尾 |
| make seed / make init | サンプル商品3件を登録 / AWS リソース設定を再適用。どちらも再実行可能 |
| make proto / make grpc | 固定したツールチェーンで Python Stub を再生成 / grpcurl で Inventory.List を実行 |
| make test | 起動中のサービスで単体・契約・HTTP・LocalStack の結合試験 |
| make scenarios | 独立した空の DB・LocalStack で業務・障害シナリオを実行。最後に試験用コンテナ・ボリュームを片付ける |
| make observe | 監視 Profile を有効化し OTLP 送信付きで起動 |
| make reset | RESET の入力を確認後、ラボの DB ボリュームを含めて削除 |

商品・注文・請求状態は PostgreSQL の名前付きボリュームに残る。固定した LocalStack Community のこの構成では AWS データは揮発する。LocalStack を停止するとオブジェクト・メッセージも失われ、DB に残った請求書キーから以前の PDF を取得できなくなる。AWS を再起動したら make init で定義を再作成し、新しい演習注文を使う。

## 監視・トレース

```bash
make observe
python3 scripts/observe_order.py
```

この演習は専用 SKU と注文を各1件作り、署名 URL の PDF と監視データを検査し、後から追跡できるよう注文 ID と Trace URL を出力する。Jaeger では BFF → Order → Inventory の同期処理、SNS/SQS の配送、Billing・File・Notification の非同期処理を同じ Trace ID で確認できる。[Jaeger](http://127.0.0.1:16686) ・ [Prometheus](http://127.0.0.1:19090) ・ [Grafana ダッシュボード](http://127.0.0.1:13000/d/lab-overview)

## テストを再現する

```bash
make test
make scenarios
# ブラウザ試験も隔離環境で実行する場合
(cd frontend && npm ci && npx playwright install chromium)
WITH_BROWSER=1 make scenarios
```

上のブラウザ手順では Node 22.16 系など Vite 対応版を使用する。既存の Chromium は CHROMIUM_PATH で指定できる。WSL にブラウザ依存が不足する場合は npx playwright install --with-deps chromium を使用する。ブラウザを使わない試験はホストに Python ライブラリや Node を追加せず実行できる。テストの停止・障害設定は通常の学習プロジェクトに影響しない。

## 教材

| 資料 | 内容 |
|---|---|
| [実行ガイド](docs/labs/runbook.md) | 12の障害シナリオの操作・復旧、原本と投影、4種類の gRPC、WebSocket、観測 |
| [シナリオ観察表](docs/labs/scenarios.md) | DB・SQS・S3 に残る状態と期待するログ |
| [アーキテクチャ](docs/architecture/system.md) ・ [シーケンス](docs/sequence/flows.md) | サービス境界、コンテナ・ネットワーク・ER 図、注文と補償の時系列 |
| [通信契約](docs/communication/contracts.md) ・ [Protobuf](proto/lab.proto) | API、イベント、N+1、ペイロードサイズと時間の読み方 |
| [AWS リソース](docs/architecture/aws.md) ・ [技術選定](docs/architecture/stack.md) | キュー・購読・保持期限、固定版、LocalStack と Moto の差 |
| [設計パターン](docs/design-patterns/patterns.md) | Outbox、Saga、冪等性、Circuit Breaker、CQRS の実装箇所と採用判断 |
| [基礎実験・トラブルシューティング](docs/labs/phase1.md) | REST の観察、DB 障害、FIFO、ポート競合の解消 |
| [要件](docs/requirements.md) ・ [進捗とロードマップ](docs/progress.md) ・ [開発指針](AGENTS.md) | 受入条件、学習順、変更時の回帰検証 |

## 認証と動作範囲

標準構成は localstack/localstack:3.8.1 を使用し、登録・トークン・課金は不要。現行の認証付きイメージに変更する場合は LocalStack Console の Auth Tokens 画面で Developer Token を取得し、Git 管理外の .env に LOCALSTACK_AUTH_TOKEN を設定する。Compose の localstack サービスにのみ環境変数を渡し、選んだ版で初期化・配送を再試験する。SDK はローカル接続ガードとテスト資格情報を使用する。[公式認証手順](https://docs.localstack.cloud/aws/getting-started/auth-token/)

実 AWS の IAM、耐久性や重複配送の頻度、実負荷の性能はこの検証の対象外。Moto Server は技術選定資料で比較した代替。ブラウザ確認は WSL2 の Chromium で実施した。

### REST で注文を追う例

```bash
curl -i http://127.0.0.1:18080/api/orders \
  -H 'Content-Type: application/json' -H 'X-Correlation-ID: first-order' \
  -d '{"id":"first-order","sku":"LAB-KEY","quantity":1}'
curl -i http://127.0.0.1:18080/api/orders/first-order
```

同じ id と内容で再送した注文は同じ行を参照する。応答の X-Trace-ID、X-RPC-Counts、Server-Timing を開発者ツールと比較できる。

## 検証記録

2026-12-10、WSL2 上で通常構成・監視 Profile と、独立した空の Compose プロジェクトから検証した。

| 検証 | 結果 |
|---|---|
| 単体・契約・HTTP・LocalStack | pytest 16件成功。業務 API、接続先ガード、イベント契約、AWS 初期化の再実行と実配送 |
| 分散処理と障害 | pytest 11件成功。DLQ 再処理、Outbox 再送、両方式の補償、並行・重複注文、CQRS、Deadline、N+1 と実測 RPC 回数、S3 バージョン、SQS 非破壊照会 |
| ブラウザ | Chromium / Playwright 4件成功。商品・注文・請求、ファイル操作、WebSocket 再接続、Swagger と通信比較 |
| 実プロセスの停止 | Billing を処理中に停止して再開し請求の一意性を確認。Inventory 停止時の同期エラーと再開後の引当、DB 停止時の live 200 / ready 503、全体復旧を確認 |
| 分離・監視 | 5ロールの他 DB への CONNECT 拒否、署名 URL の PDF、Jaeger の同一トレースに6サービス、Prometheus の6ターゲットと Grafana の5パネルを確認 |

固定版 Strawberry の内部依存からパッケージ名変更の非推奨警告が1件出る。GraphQL の Query・Mutation、DataLoader、通信比較の試験は成功した。
