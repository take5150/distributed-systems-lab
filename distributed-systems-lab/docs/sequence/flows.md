# 通信の順序

## 実装済みの商品登録

```mermaid
sequenceDiagram
    actor User as 利用者
    participant UI as React / Vite
    participant API as FastAPI
    participant I as Inventory
    participant DB as PostgreSQL
    User->>UI: SKU・名前・在庫数を入力
    UI->>API: POST /api/products
    API->>API: JSON 検証・Correlation ID 決定
    alt 入力不正
        API-->>UI: 422 とフィールド位置
    else 入力正常
        API->>I: Inventory.Create
        I->>DB: 商品と Outbox を INSERT して COMMIT
        alt SKU が重複
            DB-->>I: INSERT 対象 0 件
            I-->>API: ALREADY_EXISTS
            API-->>UI: 409
        else 登録成功
            DB-->>I: commit 成功
            I-->>API: Product
            API-->>UI: 201・Location・商品 JSON
            UI->>API: GET /api/products
            API-->>UI: SKU 順の商品一覧
        end
    end
```

## 注文から請求までの経路（orchestration）

```mermaid
sequenceDiagram
    participant B as BFF
    participant O as Order
    participant I as Inventory
    participant Q as SNS / SQS
    participant W as Billing
    participant S as S3
    participant N as Notification
    B->>O: OrderService.Create
    O->>I: Inventory.Reserve
    I-->>O: 引当後の商品
    O->>O: 注文と Outbox を commit
    O-->>B: 受付済み注文
    O-->>Q: order.created
    Q-->>N: 注文受付履歴
    Q-->>W: 独立した請求用配信
    W->>O: ClaimBilling
    alt 請求成功
        W->>S: PDF / CSV 保存
        W->>W: 請求確定と Outbox
        W-->>Q: billing.completed
        Q-->>N: 請求完了履歴
    else 業務上の確定失敗
        W-->>Q: billing.failed
        Q-->>O: 補償開始
        O->>I: Inventory.Release
        O->>O: 注文を補償済みに更新
    end
```

一時的な処理失敗は Visibility Timeout 後に再試行する。確定した業務失敗は補償開始のイベントを生成する。DLQ から復旧可能な失敗と、業務として取り消した注文は別の状態として管理する。
