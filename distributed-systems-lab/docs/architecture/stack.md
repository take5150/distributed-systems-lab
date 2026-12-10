# 技術選定とバージョン

| 実装対象 | 固定した構成 | 着眼点 |
|---|---|---|
| API | Python 3.12.11、FastAPI 0.119.1、Uvicorn 0.38.0 | 型による入力検証と OpenAPI の対応を観察。同期 ORM/SDK を呼ぶハンドラーは通常の def としてスレッドプールで実行 |
| DB | PostgreSQL 16.4、SQLAlchemy 2.0.44、psycopg 3.2.12、Alembic 1.17.0 | 一意制約、ロール、トランザクションを実 DB で学ぶ。スキーマ変更を revision で追跡 |
| AWS | LocalStack Community 3.8.1、boto3 1.40.60 | 単一コンテナで複数 API と相互配送を試せる。固定版は学習用の再現環境 |
| UI | Node 22.16.0、React/React DOM 19.2.4、TypeScript 5.9.3、Vite 7.3.1 | ビルド時に型検査。画面で確認した HTTP を Swagger と開発者ツールでも送受信できる |
| テスト | pytest 8.4.2、httpx 0.28.1 | 値の検査、OpenAPI 契約、実コンテナ間の呼出、AWS 結合を段階的に検査 |

Python の解決結果は services/api-gateway/requirements.txt、Node の間接依存は frontend/package-lock.json を参照する。Dockerfile は pip check と npm ci、tsc、Vite ビルドを実行する。Python の依存更新には 3.12 環境で requirements.in から uv pip compile -o requirements.txt を使う。Vite 7 の Node 要件を満たす 22 系を選んだ。[Vite の動作環境](https://vite.dev/guide/)

gRPC は grpcio / grpcio-tools 1.76.0 と protobuf 6.33.5、GraphQL は strawberry-graphql 0.284.1 と graphql-core 3.2.6 を使用する。依存解決だけでは新しい graphql-core の非互換を検出できなかったため、BFF 起動と実クエリで組み合わせを確認した。OpenTelemetry SDK / OTLP gRPC exporter は 1.38.0、Jaeger は 1.76.0、Prometheus は 3.5.0、Grafana は 12.2.0。PDF は ReportLab 4.4.4 で生成する。


## LocalStack と Moto Server

| 観点 | 今回の LocalStack | Moto Server を採用する場合 |
|---|---|---|
| 起動 | 固定の旧 Community イメージでトークン不要。S3/SQS/SNS のみ有効 | 認証登録なしの HTTP サーバーで boto3 を実行可能 |
| イベント | この構成で SNS のフィルター、ファンアウト、S3 Put 通知を結合テスト | S3 通知の配送先・対象イベントは Moto の実装範囲に従う。フェーズごとに同じ配送テストを通す |
| 状態・診断 | この構成の AWS データはメモリ上。awslocal、専用 health URL を利用 | 通常はプロセス内メモリで、リセット API やサーバーモードを使用。LocalStack 固有の health や awslocal は別手段に変更 |
| 切替の範囲 | compose.yaml が標準手順 | 代替案。Compose のイメージ・ポート・healthcheck・SDK endpoint の変更と統合試験が必要 |

実 AWS の IAM 判定、クロスアカウント配送、可用性、実負荷での遅延・スロットリング、保持期間や厳密なタイミングの一致はローカル試験の対象外。ローカルテスト成功を実 AWS の検証結果として扱わない。[LocalStack 3.8.1](https://github.com/localstack/localstack/tree/v3.8.1) ・ [Moto Server](https://docs.getmoto.org/en/latest/docs/server_mode.html) ・ [Moto の S3 実装範囲](https://docs.getmoto.org/en/5.1.11/docs/services/s3.html)
