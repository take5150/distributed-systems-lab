# 分散設計パターンの学習計画

業務処理は services/*-service/server.py、配送と再試行は shared/events.py、トレース伝播は shared/telemetry.py と shared/rpc.py で読める。画面での具体的な操作は [実行ガイド](../labs/runbook.md) に記載した。

| パターン・実装箇所 | 解く問題と仕組み | 利点・コスト・適用判断 | 実験（進捗表のタスク） |
|---|---|---|---|
| Database per Service・各サービスの migration | 共有 DB による変更の波及を抑える。専用 DB/ロールで契約越しに読む | 独立変更できる一方、横断 JOIN が使えない。一体で更新すべきデータは同じ境界に置く | P2-01 で他 DB 接続拒否、既存 SKU 保持を確認 |
| Event Driven / Choreography・Order/Billing/Notification | 注文確定を SNS に発行し購読者が独立して反応 | 発行側の待ち時間を短縮。依存がイベントの連鎖に分散する。直ちに確定が必要な引当は同期化 | P3-02、請求 Worker を止めて通知のみ届くことを確認 |
| Retry / Backoff・Worker と RPC client | 一時失敗だけを上限・期限付きで間隔を広げて再送 | 短時間の障害を吸収。負荷増加と重複の対価がある。入力不正は対象外 | P4-01、送信回数と時間差を照合 |
| Idempotency・Billing DB | イベント ID を一意に記録し、請求行そのものに event_id を保持し結果イベントと同時 commit | 再配信可能。記録保管と副作用の設計が必要。S3 は決定的なキーとバージョンを管理 | P4-02、同じイベント ID を2回配送 |
| Circuit Breaker・Order の Inventory client | 連続失敗で Open、待機後に限定した試行で回復を判定 | 下流障害を局所化。閾値次第で正常呼出も拒否。低頻度の呼出では検出が遅い | P4-03、下流停止と復帰時のログを観察 |
| Transactional Outbox・Order/Billing | 業務更新と未送信イベントを同一 DB トランザクションに置き別プロセスが再送 | 二重書込みの取りこぼしを防ぐ。送信済み記録の前の停止で再配信される | P5-01、DB 登録直後の送信失敗で direct/outbox を比較 |
| Saga / Orchestration・Order | 各サービスのローカル commit を状態機械で追い、失敗時は在庫解除を指示 | 複数 DB の長時間ロックを避ける。補償自体も失敗・再試行する。単一 DB 内なら通常のトランザクションを優先 | P5-02、引当後の請求確定失敗と二重補償を検証 |
| CQRS / Eventual Consistency・注文照会モデル | イベントから一覧用投影を作る。読み書きを分ける | 読取を効率化。遅延、順不同、再構築に対処が必要。最新残数の引当判断には書込モデルを使う | P5-03、投影停止・再開と遅延を測る |
| Correlation ID / Trace Context・BFF と各サービス | 処理間で相関 ID を渡し、後続で親子 Span を接続 | ログ横断とボトルネック特定が容易。属性数・保管コストが増える。機密値は ID に含めない | Phase 1 は応答とログ、P6-01 は SNS/SQS 越しの親子関係を照合 |
