# 要件と検証の対応

学習者は Windows 11 のブラウザと WSL2 のターミナル・VSCode を使う。1件の操作を入力から保存・配送まで追い、依存先を止めたときに「どこまで成功したか」を自分で判定できることを目標とする。

| 領域 | Phase 1 の受入条件 | Phase 2〜6 の実装 |
|---|---|---|
| 業務 | 商品を登録・表示・置換・在庫更新・削除できる。重複と不正入力を識別できる | 注文・引当・キャンセル・請求・ファイル・通知を個別サービスで管理 |
| 通信 | React → REST → PostgreSQL を Network、ヘッダー、JSON、対応する行で追える | REST/gRPC/GraphQL の同一データ比較、4種の RPC、WebSocket 再接続 |
| AWS | トークン不要で S3/SQS/SNS が起動。再初期化しても重複せず、実配送を検証できる | Worker、再処理、遅延・重複・補償、署名 URL、非同期進捗 |
| 障害 | DB 停止中に live と ready の差が見え、復旧後に登録データを取得できる | 12の障害シナリオ。原因、状態遷移、再試行上限、補償結果を記録 |
| 観測 | 相関 ID とログで REST を追跡。キューの件数は可視性を変更せず照会 | 同期・非同期の Trace/Span、レイテンシ分位点・失敗率・Worker 処理量 |
| 再現性 | 固定依存と Compose による起動、health、seed、test、確認付き reset。公開ポートは localhost | 各フェーズで既存データ保持・回帰試験、監視はオプションの Profile |
| 分離 | 商品を専用 DB・非管理者ロールで保持。実 AWS への接続を拒否 | サービス単位の DB・ロール。DB の直接参照を排し契約を通じて連携 |

## Phase 1 で使う技術を試す順番

| 技術 | 仕組み・適した場面 | コスト・適用しにくい場面 | 読む場所・試す操作 |
|---|---|---|---|
| Compose | サービス名で接続し、health と完了条件で起動順を表す。手元で同じ環境を再構築する用途 | ホスト資源を共有し、複数ノードの可用性は測れない | compose.yaml → make up、make health |
| REST / FastAPI | HTTP メソッド・ステータスでリソースを操作。型から入力検証と仕様を生成 | 頻繁な小さい内部呼出では JSON と往復が重くなる | app/catalog.py → Swagger UI で POST、同一 SKU を再送 |
| PostgreSQL / SQLAlchemy / Alembic | 主キー、行ロック、commit で一つの DB 内の整合性を守る。revision を順に適用 | 複数 DB にまたがる操作には別の設計が必要 | services/inventory-service/catalog_schema.py、migrations/ → DB の商品と API 応答を照合 |
| React / Vite | ブラウザの操作とデータ取得をつなぎ、同一オリジンで BFF へ転送 | 画面の状態と永続データの鮮度が異なる。更新時刻と応答の確認が必要 | frontend/src/main.tsx → 商品台帳を変更、Network を観察 |
| SNS / SQS | 属性で購読先を選び、購読者ごとのキューに配信。独立した処理や滞留観察に適する | 順不同・再配信・遅延を扱う必要がある。即時の在庫判定には不向き | infrastructure/localstack/bootstrap.py → tests/test_local_aws.py、FIFO 演習 |
| S3 とイベント | バイト列をバージョン付きオブジェクトにし、軽量な参照通知を送る。成果物の保管に適する | 通知と DB 更新は別々に成立する。強い原子性が必要な更新には調停が必要 | tests/test_local_aws.py → Put の versionId と通知内キーを確認 |
| Liveness / Readiness | プロセスの生存と依存先への操作成功を別経路で測る。障害範囲の特定に使う | 探査は依存先に負荷を掛け、全業務の成功までは保証しない | app/main.py → DB を停止して live と ready を比較 |

各テストの実行方法は README、具体的な操作は labs/phase1.md、実装単位と受入条件は progress.md にまとめた。
