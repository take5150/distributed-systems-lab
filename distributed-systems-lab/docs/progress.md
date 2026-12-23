# 進捗と開発ロードマップ

2026-12-10。Phase 1〜6 を実装。下表は開発単位と受入条件。障害シナリオは make scenarios で使い捨ての Compose 環境に再現できる。実測結果は README の検証記録に記載した。

| フェーズ | ID | 実装・受入条件 | 依存 |
|---|---|---|---|
| 1 基盤 | P1 | Compose、REST 商品台帳、React、Alembic、DB/LocalStack、初期化。正常・異常応答と実配送を検証 | 完了記録は README |
| 2 分割 | P2-01 | Inventory 独立コンテナに既存 catalog と migration を移管。BFF から DB 権限を除去。Order 専用 DB とロール追加、相互接続拒否をテスト | P1 |
| 2 同期 | P2-02 | proto/lab.proto の lab.v1 契約、生成コード分離、make proto・grpcurl、Unary、Interceptor、Metadata、Deadline。Inventory の商品・引当・解除、Order の作成・照会・キャンセル・状態更新を gRPC 化 | P2-01 |
| 2 集約 | P2-03 | Strawberry Query/Mutation、入れ子の注文と商品、N+1 再現とリクエスト別 DataLoader。REST と項目値・呼出回数を比較 | P2-02 |
| 3 イベント | P3-01 | スキーマと安定したイベント ID を定義。注文・在庫変更を発行、SNS/SQS フィルターを拡張。JSON 契約テスト | P2-02 |
| 3 請求・通知 | P3-02 | Billing/Notification と専用 DB を追加。ロングポーリング、成功後の DeleteMessage、請求状態・PDF/CSV、完了イベント、通知履歴を実装 | P3-01 |
| 3 ファイル | P3-03 | File サービス、専用 DB、Put/Get/Delete/List、メタデータ、署名 URL、S3 通知 Worker。ホストから署名 URL が有効であることを確認 | P3-01 |
| 3 UI | P3-04 | 注文・請求・通知一覧、ファイル送受信、版・通知履歴の画面。BFF の gRPC 経由で操作 | P3-02/03 |
| 4 再試行 | P4-01 | 一時失敗分類、指数バックオフ、DLQ 再処理、遅延配信、FIFO の順序/重複排除、visibility 超過、キュー実受信と非破壊照会を比較 | P3-02 |
| 4 整合性 | P4-02 | Inbox の一意制約、並行配信・処理途中の停止・再実行テスト。DB と外部成果物の整合性を検証 | P4-01 |
| 4 障害操作 | P4-03 | gRPC 失敗・遅延・締切・Circuit Breaker、DB/SQS/S3 故障、重複・Worker 停止/再開を UI または CLI から再現。Docker Socket は公開しない | P3-04、P4-02 |
| 5 発行保証 | P5-01 | direct/outbox 切替。DB commit 後の送信失敗と再送を比較。Relay の多重起動と送信後クラッシュをテスト | P4-02 |
| 5 補償 | P5-02 | 確定失敗イベントに反応する Choreography と Order 主導の Orchestration を段階的に比較。補償後の在庫・注文状態、重複補償を検証 | P5-01 |
| 5 読取 | P5-03 | CQRS 投影、バージョンによる重複・順序対策、投影停止中と追随後の Eventual Consistency を観察 | P5-01 |
| 6 観測 | P6-01 | OpenTelemetry、Jaeger、Prometheus、Grafana を observability Profile に追加。同期/非同期 trace とイベント ID・再試行回数のログ、成功/失敗数、平均・p50/p95/p99、キュー滞留と Worker 件数 | P5 |
| 6 リアルタイム | P6-02 | 双方向 WebSocket、再接続・履歴補完、注文状態と非同期進捗。Server/Client/Bidirectional Streaming を Unary に追加して grpcurl と BFF から検証 | P3-04、P6-01 |
| 6 比較 | P6-03 | REST/GraphQL/BFF 経由 gRPC の実行画面。同一データで入出力、失敗、時間、直列化とペイロードサイズを比較。転送量は別測定 | P6-02 |

## 設計パターン演習（2026-12-23）

P3-02・P5-01〜03 の処理を [一件の注文から読む演習](labs/runbook.md#設計パターン演習) を追加した。注文ごとに原本、Outbox、投影、通知を比較し、演習注文では受信済みのイベントを選んで同じ投影 SQL を実行できる。通常注文と既存データは自動投影する。

| 検証 | 結果 |
|---|---|
| 通常環境 | `docker compose config -q`、`make proto`、`make up`、`make health`、`make seed`、`make test` が成功。LocalStack 3.8.1、依存先8件正常、pytest 16件成功。既存のサンプル3件を保持 |
| ソース表示 | TypeScript と Vite のビルド成功。Chromium で5テーマの18関数と既存注文の表示を確認 |
| 隔離環境 | `WITH_BROWSER=1 make scenarios` 成功。LocalStack 3.8.1 で基本16件、分散処理12件、Chromium 5件が成功。手動投影と通常注文の並行動作、逆順・重複適用、他注文のイベント拒否、DB の権限分離、請求・在庫・DB の停止と復旧を確認 |

今回は実 AWS への配送と監視 Profile の再検証は対象外。Strawberry の依存パッケージ名変更に関する既知の非推奨警告が1件出た。

## 学習順

1. Phase 1 の labs/phase1.md を実施し、HTTP の応答と DB の行、SDK 呼出とキュー状態を対応付ける。
2. Phase 2 で1回の注文がどの同期依存を待つかをログと grpcurl で追う。
3. Phase 3・4 で受付と完了の時刻を分け、再送・重複・DLQ を再現する。
4. Phase 5 で意図的な二重書込みの失敗を起こし、Outbox と補償を比較する。
5. Phase 6 で遅延を trace とメトリクスに結び付け、プロトコル比較を実測する。
