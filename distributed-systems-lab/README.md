# Distributed Systems Lab

WSL2 と Docker Compose で、注文を在庫引当・非同期請求・ファイル生成・通知まで追跡する学習用アプリケーション。各サービスを停止して、同期呼出の失敗と非同期キューの滞留を比較できる。

## 起動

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

BFF の公開ポートはホストの既存サービスと共存できる 18080。React は5173、LocalStack は4566。変更は .env.example を .env にコピーし WEB_PORT / API_PORT / AWS_PORT を指定する。各業務サービスの gRPC は localhost の 50151〜50155。PostgreSQL は Compose 内でのみ待ち受ける。[OpenAPI 定義](http://127.0.0.1:18080/openapi.json) ・ [Readiness](http://127.0.0.1:18080/api/health/ready)

## 注文を動かしながら設計を読む

[ダッシュボード](http://127.0.0.1:5173) の「設計パターン演習」で商品を選び、「演習注文を作成」を押す。通常の注文と同じく在庫を1点引き当て、請求・ファイル生成・通知まで実行する。演習注文は読取モデルへの反映だけを手動で進める。

1. 書込モデルが `completed · v3`、読取モデルが「未反映」の時点で、Outbox と通知の `order.created` を開き、イベント ID を照合する。
2. 「v1 を反映」→「v3 を反映」→「v1 を反映」の順で押す。「実装を読む」の「CQRS」→ `apply_projection` で、最後の操作で版が戻らない理由を確かめる。
3. [演習の手順と読みどころ](docs/labs/runbook.md#設計パターン演習) に沿って、注文受付から非同期処理、障害時の補償までを追う。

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
