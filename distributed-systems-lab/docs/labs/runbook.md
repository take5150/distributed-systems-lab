# 実行ガイド

## 設計パターン演習

`make up` と `make seed` の後、「設計パターン演習」を開く。構成図で Order → Inventory の同期引当、Outbox → SNS → SQS の配送、Billing → S3 → File の作成通知を辿る。各ノードから「実装を読む」を開き、トランザクション境界とメッセージ・RPC の説明を、ファイル名・行番号付きの Python 関数で確認できる。手元で変更したソースは `make up` で再ビルドしてから確認する。

在庫のある商品を選んで演習注文を作成し、図で見た経路を一件の注文で辿る。

| 操作と観察 | 読む関数 | 考えること |
|---|---|---|
| 演習注文を作り、Outbox の最初の行で `accepted` を見る | 注文と在庫引当 → `Create`、`reserve_pending` | 在庫を同期で引き当てると、注文受付の時点で何を保証できるか |
| `order.created` を開き、Notification 側の同じ ID を探す | Outbox → `transition`、`enqueue`、`relay` | 注文を更新した直後にプロセスが落ちても、未送信イベントをどこから再送できるか |
| 通知で `billing.completed` を探し、Order の `order.completed` と比較する | イベント駆動 → `consume`、`bill`、`notify`、Saga → `on_result` | 請求の完了と注文の完了を記録するのはそれぞれ誰か。通知の連番は購読側の記録順で、注文の版と独立している |
| v1 → v3 → v2 → v3 の順に反映する | CQRS → `project`、`ApplyEvent`、`apply_projection` | 読取モデルは未反映 → accepted → completed と進み、以降は v3 を保つ。各イベントに状態全体が入っているため、中間の版を飛ばせる。増減量だけを送ると何が起きるか |

通常の「注文・請求・通知」で作った注文も「追跡する注文」から選べる。通常は `order-view` の Worker が自動で投影する。演習では Worker が届いたデータを `projection_inbox` に保存してから SQS のメッセージを削除する。反映ボタンは保存済みのデータに投影 SQL を実行するため、繰り返し押しても在庫引当や請求は再実行されない。画面を閉じても手動の注文は残るので、再度選んで最新版を反映する。

「送信待ち」が続く場合は「障害検証」で order の「イベント送信失敗」を、「受信待ち」が続く場合は「CQRS 投影停止」を確認する。これらのスイッチはサービス全体に作用する。請求を確定失敗させて2方式の補償を比較する手順は後述の障害演習を参照。

## 一件の注文を最後まで見る

1. make up、make seed を実行し、画面「注文・請求・通知」で商品と数量を選ぶ。通常設定は outbox / orchestration。
2. 表示された注文 ID を控える。accepted → billing → completed と進む。短時間で完了する場合も通知履歴に各イベントが残る。
3. 請求一覧のキーを「ファイル管理」で検索し、PDF または CSV をダウンロードする。メタデータのバージョン ID、通知履歴のキー、受信したイベント ID を照合する。
4. 「通信検証」で同じ注文 ID の比較を実行する。REST は URL に ID を載せるので要求本文は0バイト。GraphQL は query と variables、gRPC は直列化した Key と Order のサイズを計測する。応答の JSON エンベロープも計測に含む。REST/GraphQL は BFF の HTTP 入口、gRPC は Order の RPC 入口から同じ Get を実行する。この経路差を含む時間なので、結果はプロトコル単体の速度を表さない。
5. 「通信検証」の GraphQL で下記の true / false を切り替える。一覧に2件以上あると、素朴な Resolver は注文ごとに在庫を照会し、DataLoader は同一リクエストを1回の Batch にまとめる。結果の rpc_counts は実際に Resolver が発行した呼出数。
6. WebSocket の ping 送信と切断・再接続を試す。BFF は Notification の Watch を受け、ブラウザは連番 after 以降を再購読する。到着順と業務の版番号は別々に観察できる。

```graphql
{ orders { id status product(batched: true) { sku name stock } } }
```

## gRPC を直接実行

以下は WSL のシェルで実行する。make proto は固定版の grpcio-tools で2つの Python Stub ファイルを再生成する。make grpc は grpcurl による商品一覧。サービスごとのポートは Inventory 50151、Order 50152、Billing 50153、File 50154、Notification 50155。

```bash
rpc() { docker compose --profile tools run --rm -T --no-deps grpcurl -plaintext -import-path /proto -proto lab.proto "$@"; }
rpc -H 'x-correlation-id: grpc-demo' -max-time 2 -d '{"id":"LAB-KEY"}' inventory-service:50051 lab.v1.Inventory/Get
# 在庫を変更するため、演習用 SKU を商品台帳で一つ作成して使う
printf '%s\n' '{"sku":"LAB-STREAM","stock":3}' '{"sku":"LAB-STREAM","stock":4}' | rpc -d @ inventory-service:50051 lab.v1.Inventory/ImportStock
printf '%s\n' '{"id":"LAB-KEY"}' '{"id":"LAB-HUB"}' | rpc -d @ inventory-service:50051 lab.v1.Inventory/StockSession
rpc -d '{"id":"注文ID"}' order-service:50051 lab.v1.OrderService/Watch
```

ImportStock は送信が閉じた時点で1トランザクションを確定して件数を返す。StockSession は受信ごとに SKU と残数を返す。Watch は変化した版だけを送信し終端状態でストリームを閉じる。ブラウザの通信検証画面でも3種のストリームを BFF 経由で試せる。gRPC-Web はブラウザに専用クライアントとプロキシを追加する発展テーマ。

## 障害の入れ方と戻し方

業務コンテナのチェックボックスは各サービスの switches に保存される。試験の終了時に外す。BFF の SQS 送信失敗だけはプロセス内の設定。「一時停止」は次回のポーリングを止めるため、進行中の受信が終わるまで約2秒待つ。

| シナリオ | 実行操作 | 復旧操作・観察箇所 |
|---|---|---|
| 1 | 通常設定で注文 | 通知の order.completed、請求1行、S3 に2ファイル |
| 2〜4 | 障害検証 → billing の「Worker 一時停止」→ 注文2件。「AWS リソース」で billing の件数・本文を非破壊照会 | 一時停止を解除。注文の状態とキューの減少を確認 |
| 5〜7 | billing の「受信後に失敗」→ 注文。retry_count をログで追い、billing-dlq に移動するまで待つ | 失敗を解除し billing-dlq の「DLQ から1件再処理」。本文の event_id と請求 DB の一意キーを照合 |
| 8 | billing の「同じメッセージを2回処理」→ 注文 | 解除後、請求1行・同一の PDF/CSV キーを確認。途中停止は後述 |
| 9 | order の「イベント送信失敗」を有効化。注文の発行方式 direct で登録 | HTTP 503 でも注文原本は accepted。order.created の未送信行がないため、解除しても請求は開始しない。その注文は画面からキャンセル可能 |
| 10 | 同じ障害のまま outbox で注文し、outbox の attempt と next_try を見る | 解除すると自動再送、sent_at を記録。SNS から billing・notification に配送される |
| 11 | billing の「請求を業務上の確定失敗にする」→ 注文。補償方式を変えて2回試す | 失敗を解除。両方式で compensated と在庫復元。orchestration では Order の Release RPC、choreography では Inventory の billing.failed 受信を確認 |
| 12 | docker compose stop inventory-service の間に REST で既存 SKU を注文 | 同期呼出は503/504、注文原本は reserving。docker compose start inventory-service 後、同じ ID で引当を再開。Billing 一時停止時の accepted と比較 |

```bash
docker compose logs -f --tail=30 order-service inventory-service billing-service
docker compose exec postgres psql -U orders_app -d orders -c 'SELECT id,status,version FROM orders ORDER BY created_at DESC LIMIT 8'
docker compose exec postgres psql -U orders_app -d orders -c 'SELECT id,attempt,next_try,sent_at FROM outbox ORDER BY seq DESC LIMIT 8'
docker compose exec postgres psql -U billing_app -d billing -c 'SELECT * FROM invoices'
docker compose exec localstack awslocal s3 ls s3://dsl-invoices/ --recursive
```

### 追加の比較

- **readiness と DB**。docker compose stop postgres 後に /api/health/live と /api/health/ready を取得する。業務サービスの Health はそれぞれの DB に SELECT 1 を送る。docker compose start postgres で復旧する。
- **Deadline と Circuit Breaker**。inventory の遅延を有効化し、1.2秒の引当締切を超える注文を繰り返す。失敗3回で5秒間 Open。次の1件だけで回復を試す。未確定注文は同一要求として再試行する。安定した注文 ID を指定すると HTTP 再試行との重複を防げる。
- **Visibility Timeout と中断**。billing の「処理が可視性期間を超過」を有効化して注文。17秒待機中、15秒でキュー上のメッセージが再び可視になる。処理中に docker compose stop billing-service、docker compose start billing-service を実行し、遅延を解除する。再配信後の請求行数とファイルキーを見る。
- **CQRS**。order の「CQRS 投影停止」を有効化して注文し、一覧の照会モデルを切り替える。解除後に一覧更新。古いイベントを受信しても version が増える場合だけ上書きする。
- **ファイル**。file の「S3 保存失敗」でアップロードの 503 を確認し、解除して同じキーに2回アップロードする。S3 通知の version と /api/files/content?key=…&version=… で各版を照合する。
- **SQS**。「非破壊で本文を確認」は LocalStack 固有 API。実際に受信すると ReceiptHandle が発行され可視性が変わる。Standard の遅延秒と FIFO の MessageGroupId を比較する。gateway の「SQS SendMessage 失敗」は教材からの直接送信・DLQ 再送で確認する。Order の障害は SNS Publish の境界に注入される。[LocalStack の SQS 開発用 API](https://docs.localstack.cloud/aws/services/sqs/)

## 可観測性

make observe は observability Profile と OTLP エンドポイントを設定して起動する。python3 scripts/observe_order.py は教材用の商品・注文各1件を作り、署名付き PDF、6サービスの Span、6個の scrape target、Grafana のダッシュボードを確認する。出力した Jaeger URL で一連の処理を追う。HTTP 応答の X-Trace-ID と X-Correlation-ID でも辿れる。Prometheus の lab_queue_messages はスクレイプ時の近似値。lab_operations_total の kind="worker" で成功・失敗数、lab_duration_seconds_bucket で分位点を計算する。ダッシュボードの HTTP 件数・平均は BFF 起動時からの累計。

## 分散処理の比較

[比較画面](http://127.0.0.1:5173/#compare) でテーマを選び「比較を実行」を押す。先に「障害検証」で意図しない障害が有効になっていないか確認する。実行中は同じ画面を開いたままにする。画面を離れると後続の操作を中止する。すでに受け付けた処理は継続する。

| 実験 | 操作と観察点 | 期待結果 |
|---|---|---|
| 応答消失 | 在庫10の専用商品を条件ごとに用意。Order.Create 成功後に Gateway が成功応答を破棄して HTTP 504 を返す。数量1で再試行 | 同一 ID なら注文・在庫減少・請求が各1、新しい ID なら各2。通信エラーだけから注文の失敗を判断できない |
| 水平分散 | 同じ負荷を一時 SQS キューで処理。API Gateway コンテナ内で起動した1または3個の独立プロセスが9通を競合受信し、各250 msの処理を模擬 | PID ごとの合計は9件。最初の受信開始から最後の削除までを比較。起動と投入は計測外。割り当ては均等とは限らない |
| 順序逆転 | 注文完了後、手動投影用の受信記録を指すイベント ID を一時キューへ1通ずつ逆順に送り、Order.ApplyEvent を呼ぶ | 参考列は無条件で上書きした場合。実際の order_view は新しい版だけを採用するため v3 を維持。元の SNS 配送順には依存しない |
| 障害の連鎖 | 引当遅延を 0、600、1400、1600、1800、0 ms とする。Order から Inventory の期限は1200 ms | 他の注文がない正常な環境では HTTP 201、201、504、504、504、503。最後は遮断で即時失敗。遅延指定は初回だけで、Order が引当待ちを自動復旧する |
| 契約変更 | 同じ3件を2本の一時キューに配り、新旧 Consumer の判定を比較 | v1 に任意項目 unit を追加しても両方が受理。quantity を units に変更した v2 は新 Consumer のみ受理。新しい読者を先に配備する理由を考える |

障害の連鎖では Order の共通 Circuit Breaker が約5秒間開く。他の注文も影響を受け、並行する成功リクエストで連続失敗回数がリセットされることもある。専用商品は TRIAL-、注文は trial- で始まる。商品、注文、請求、通知、ファイルは観察用に残る。30秒で観察を打ち切った場合も「注文・請求・通知」で確認できる。

水平分散と契約変更は専用 Consumer を使う。通常の Billing の台数と業務イベントの v1 検証は変更しない。一時キューは終了時に削除する。隔離環境で画面を含めて再現するには Chromium と Playwright を用意して `WITH_BROWSER=1 make scenarios` を実行する。
