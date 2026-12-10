# システム、コンテナ、データの境界

## 起動とネットワーク

```mermaid
flowchart LR
  subgraph host["WSL2・Windows の localhost"]
    browser["ブラウザ"]
    cli["curl / grpcurl"]
  end
  subgraph net["Compose の専用 bridge"]
    ui["frontend :5173"]
    api["api-gateway :8000"]
    svc["業務コンテナ 5台 :50051"]
    pg[("PostgreSQL :5432")]
    aws["LocalStack :4566"]
    dbinit["db-init"]
    awsinit["aws-init"]
    dbinit --> pg
    awsinit --> aws
    ui -->|"REST / GraphQL / WebSocket"| api
    api -->|"HTTP/2 gRPC"| svc
    api -->|"リソース照会・SQS 演習"| aws
    svc -->|"各自の DB へ SQL"| pg
    svc -->|"S3 / SNS / SQS"| aws
  end
  browser -->|5173| ui
  cli -->|18080| api
  cli -->|"50151〜50155"| svc
```

一つの Python イメージから BFF と5種類のサーバーを起動する。各サービスには独立したプロセス・接続ロール・停止単位がある。BFF は業務 DB の接続文字列を持たない。初期化ジョブは正常終了すると Exited (0) になる。既存 pgdata でも db-init が不足する DB とロールを作り、各サービス自身が Alembic を実行する。Inventory は Phase 1 の catalog と SKU をそのまま引き継ぐ。PostgreSQL のホスト公開ポートはない。

## 業務と配送

```mermaid
flowchart LR
    bff["BFF"] -->|gRPC| orders["Order"]
    bff -->|gRPC| inventory["Inventory"]
    bff -->|gRPC| billing["Billing"]
    bff -->|gRPC| files["File"]
    bff <-->|履歴と通知ストリーム| notify["Notification"]
    orders -->|引当・解除| inventory
    billing -->|請求開始の状態遷移| orders
    orders -.-> sns["SNS dsl-events"]
    inventory -.-> sns
    billing -.-> sns
    sns -.-> bq["billing"]
    bq -.-> billing
    sns -.-> oq["order-results / order-view"]
    oq -.-> orders
    sns -.-> iq["inventory-saga"]
    iq -.-> inventory
    sns -.-> nq["notification"]
    nq -.-> notify
    billing -->|請求書| bucket["S3"]
    files -->|ファイル操作| bucket
    bucket -.-> fq["file-events"]
    fq -.-> files
```

同期呼出は期限内に結果を返す。注文受付の応答時点で請求は未確定の場合がある。Worker のポーリングを止めても他の購読者は動作を続ける。注文の参照先は原本の orders と投影の order_view を切り替えられる。

| コンテナ | DB / ロール | 主なテーブル |
|---|---|---|
| inventory-service | catalog / catalog_app | products、reservations、outbox |
| order-service | orders / orders_app | orders、order_view、outbox |
| billing-service | billing / billing_app | invoices、outbox |
| file-service | files / files_app | file_events |
| notification-service | notifications / notifications_app | notices |

各 DB の switches はそのサービスの障害設定を保持する。PUBLIC の CONNECT を取り消し、別サービスの DB に接続できないことを tests/db_isolation.py で検査する。注文 ID と SKU によるサービス間の関連はアプリケーション契約上の参照である。

```mermaid
erDiagram
    PRODUCTS ||--o{ RESERVATIONS : "SKU の引当"
    ORDERS ||--o| RESERVATIONS : "注文 ID"
    ORDERS ||--o| INVOICES : "注文 ID"
    ORDERS ||--o| ORDER_VIEW : "状態を投影"
    ORDERS ||--o{ NOTICES : "イベント"
    PRODUCTS { string sku PK int stock string name }
    RESERVATIONS { string order_id PK string sku int quantity boolean released boolean consumed }
    ORDERS { string id PK string sku int quantity string status int version string saga string delivery }
    ORDER_VIEW { string id PK string status int version }
    INVOICES { string order_id PK string event_id UK string status string pdf string csv }
    NOTICES { int sequence PK string event_id UK string event_type string order_id }
    FILE_EVENTS { string identity PK string key string version string event }
    OUTBOX { int seq PK string id UK json body int attempt datetime next_try datetime sent_at }
```

## 読み始める場所

- ブラウザと BFF の境界は frontend/src/laboratory.tsx、services/api-gateway/app/business.py、graph.py、experiments.py。
- サービスごとの処理・状態遷移は services/*-service/server.py、永続化の履歴は各ディレクトリの migrations/versions/。
- HTTP/2 契約は proto/lab.proto。shared/rpc.py が Metadata、Deadline、Status、Interceptor を扱う。生成物は proto/generated/。
- shared/events.py は配送、Outbox、再試行を担当する。業務上の成功・補償の判断はサービス側に置く。
- 監視 Profile は infrastructure/observability/。Jaeger が OTLP を受信し、Prometheus は BFF と5サービスをスクレイプする。Grafana のデータソースと5パネルは起動時に自動登録される。
