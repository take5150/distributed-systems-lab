# Distributed Systems Lab の開発指針

リポジトリのルートから操作する。README.md、docs/progress.md、対象フェーズの受入条件を先に読む。Phase 1〜6 の成果は同じリポジトリで動作する。各フェーズを単独で起動・検証できる単位で進め、完了した項目と実行した検証を進捗表に記録する。

- 既存データ、ユーザーの変更、未追跡ファイルを保護する。DB の変更は Alembic の新しい revision として追加する。
- サービスの業務ロジックは各サービスが所有する。業務サービスごとに DB、ログインロール、CONNECT 権限を分離し、外部キーや JOIN をサービス境界にまたがせない。
- AWS SDK はローカル接続ガードとダミー資格情報を経由させる。公開ポートはループバックに限定し、Docker Socket、実 AWS 資格情報、認証トークンをアプリに渡さない。
- Python は型ヒントを使い、トランザクション境界や再試行の理由を日本語で説明する。生成 Stub は proto/generated/ に分離する。
- ランタイムの直接・間接依存を固定する。Python の変更は requirements.in と requirements.txt、Node の変更は package.json と package-lock.json を一緒に更新する。
- docker compose config -q、make up、make health、make test を実行する。分散処理の変更は make scenarios、UI の変更は WITH_BROWSER=1 make scenarios で検査する。実際に使ったエミュレーターと未検証事項を記録する。
- seed と AWS 初期化は再実行可能にする。テストデータには専用の識別子を付け、自分で作成したものだけを片付ける。全データの削除には make reset の明示確認を使う。
