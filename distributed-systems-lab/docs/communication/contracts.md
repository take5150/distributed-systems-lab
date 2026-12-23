# 通信仕様

## Phase 1 の REST

ベースパスは /api。リクエストと通常のレスポンスは application/json。X-Correlation-ID に英数字・ドット・アンダースコア・ハイフンで最大64文字の値を渡すと応答ヘッダーとログに引き継ぐ。省略時・不適合時は UUID を採番する。Swagger UI にはローカルの JS/CSS を同梱した。

| メソッド・パス | 入力 | 正常 | 主な異常 |
|---|---|---|---|
| POST /products | sku、name、stock | 201、登録内容、Location | 409 重複、422 入力不正 |
| GET /products | なし | 200、SKU 昇順の配列 | 503 DB 障害 |
| GET /products/{sku} | SKU | 200、商品 | 404 |
| PUT /products/{sku} | name と stock | 200、置換後の商品 | 404、422 |
| PATCH /products/{sku} | stock | 200、更新後の商品 | 404、422 |
| DELETE /products/{sku} | SKU | 204、ボディなし | 404 |
| GET /health/live | なし | 200、プロセス応答 | コンテナ停止時は接続失敗 |
| GET /health/ready | なし | 200、依存先ごとの判定 | 503、down の依存先を返す |
| GET /resources | なし | 200、バケット名・トピック名・キュー名と件数 | 503 依存先エラー |

SKU は大文字英数字で始まる最大32文字（以降は大文字英数字・ハイフン・アンダースコア）。名前は前後空白を除いて1〜100文字、在庫は0〜2147483647の整数。入力例は Swagger UI、フィールドの正確な定義は起動中の /openapi.json で確認できる。

## gRPC の契約

| RPC の型 | 主な用途と入出力 | 検証方法 |
|---|---|---|
| Unary | OrderService.Get(Key) → Order、Inventory.Reserve(Reservation) → Product | gRPC 直接呼出と BFF 経由の同一注文を比較 |
| Server Streaming | OrderService.Watch(Key) → stream Order | 状態変化の順序、キャンセル後の終了を確認 |
| Client Streaming | Inventory.ImportStock(stream Stock) → Count | 複数件送信後の close と集約結果を確認 |
| Bidirectional | Inventory.StockSession(stream Key) → stream Product | 送受信を独立進行し、返った SKU と入力順を照合する |

proto/lab.proto に契約、proto/generated/ に Stub を配置する。Metadata に correlation ID とトレースコンテキストを渡す。Deadline を下流へ引き継ぎ、Interceptor で RPC 名と所要時間を記録し、業務例外を gRPC Status に変換する。NOT_FOUND、INVALID_ARGUMENT、DEADLINE_EXCEEDED、UNAVAILABLE を BFF で 404、422、504、503 に変換する。4方式の grpcurl 例は [実行ガイド](../labs/runbook.md) を参照。

## 通信方式の比較

| 方式 | 採用場面 | 費用・扱いにくい場面 |
|---|---|---|
| REST / JSON | ブラウザの CRUD、HTTP ステータスやキャッシュを利用する公開境界 | 関連データで複数往復や不要な項目が生じる |
| gRPC / Protobuf | 内部の型付き契約、連続するメッセージ、締切の伝播 | Stub 配布と HTTP/2 が必要。ブラウザは BFF 経由。gRPC-Web は追加演習 |
| GraphQL / JSON | 複数サービスの情報を画面ごとに選択して統合 | Resolver 単位の N+1 とクエリ負荷を管理する |
| WebSocket | 接続中の進捗や状態変化の即時通知 | 再接続と欠落期間の履歴取得が必要。単発照会は HTTP が簡単 |

Phase 6 の比較では既存の同一注文 ID・同一フィールド集合・同一件数を固定し、成功・存在しない ID を別に測る。比較クライアントから各呼び出しの完了までを計測し、HTTP 応答の Server-Timing に下流呼出を含む BFF 処理時間を別記する。リクエスト・レスポンス別に JSON の UTF-8 バイト数または Protobuf の直列化バイト数を保存する。HTTP ヘッダー、gRPC フレーム、圧縮、TCP/IP を含む転送量はパケットキャプチャが必要で、画面の計測対象外となる。GraphQL の DataLoader はリクエスト単位にし、同じ一覧に対するバックエンド呼出数を素朴な Resolver と比較する。

## SNS アプリケーションイベントの設計

Phase 1 は SNS の購読フィルターと S3 ネイティブ通知を設定する。業務イベントの発行開始は Phase 3。SNS の String 属性 event_type に本文の種別と同じ値を入れる。RawMessageDelivery により SQS の Body はイベント JSON。バージョンが異なるイベントは契約テストで互換性を確認する。

```json
{
  "schema_version": 1,
  "event_id": "40376ef9-6189-482e-8105-6d9d3054839a",
  "event_type": "order.created",
  "occurred_at": "2026-12-10T06:00:00Z",
  "correlation_id": "order-demo-1",
  "aggregate_id": "ord-001",
  "headers": {"x-correlation-id":"order-demo-1","traceparent":"00-0123456789abcdef0123456789abcdef-1122334455667788-01"},
  "data": {"id":"ord-001","sku":"LAB-KEY","quantity":1,"status":"accepted","version":1,"saga":"orchestration"}
}
```

再送時も event_id を維持する。headers フィールドに traceparent と必要に応じ tracestate を載せ、受信時にコンテキストを復元する。S3 ネイティブ通知は別形式で、Records 内の bucket.name、object.key、versionId から処理対象を特定する。


## BFF の業務・実験 API

正確な URL とパラメータは /openapi.json に掲載する。/api/orders の POST で sku、quantity、任意の id、delivery、saga を受け付ける。id は再試行時に同じ値を指定する。未指定なら発行された id を使って /api/orders/{id} を取得する。/api/orders?projected=true は投影側、POST /api/orders/{id}/cancel は受付済み注文のキャンセル。/api/invoices、/api/notifications?after=0 は履歴取得。

設計パターン演習では `POST /api/orders` に `manual_projection: true` を指定する。既定値は false。手動投影は delivery が outbox のときに使える。同じ注文 ID での再試行時もこの設定を引き継ぐ。

- `GET /api/lab/orders/{order_id}` は Order の原本・投影・Outbox と、Notification がその注文で記録した通知を返す。未投影なら projection を省略する。sent は SNS への送信記録、received は手動投影用の受信記録を表す。通知サービスに接続できないときは notices が null になる。
- `POST /api/lab/orders/{order_id}/projection/{event_id}` はその注文の受信記録から読取モデルを更新し、適用後の状態を返す。該当する受信記録がなければ 404。古い版や同じ版を適用しても現在の版を維持する。
- `GET /api/lab/sources` は演習用に選定した関数のファイル名・先頭行・コードを返す。

/api/files の PUT はキーをクエリ、ファイル本体をバイナリの HTTP ボディで受け取る。GET は一覧、DELETE は削除。/api/files/content、metadata、url は key と任意の version を受け付ける。/api/files/events は処理済み S3 イベントを返す。署名 URL はホストのループバック用で有効期間300秒。

POST /graphql は Strawberry Query と Mutation。/api/ws?after=連番 は WebSocket で通知と ping 応答を提供する。/api/lab/ 配下に比較、3種のストリーム橋渡し、障害スイッチ、SQS 操作をまとめた。共有する Protobuf 型、フィールド番号、全 RPC の要求と応答は [契約ファイル](../../proto/lab.proto) で確認できる。
