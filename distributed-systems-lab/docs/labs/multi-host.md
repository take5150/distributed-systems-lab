# Kubernetes で注文と請求を複数ホストに分散する

配備先は専用の Kubernetes クラスターの `dsl-lab` 名前空間。別々の Linux マシンや VM で動かす場合は K3s の手順を使う。手元の PC でノード配置を試す場合は [kind の手順](#kind) を使う。

| 確認する処理 | 配置のルール |
|---|---|
| 注文時の在庫引当 | Order と Inventory は異なる `kubernetes.io/hostname` に配置する。gRPC は `inventory-service:50051` へ接続する |
| 非同期請求 | Billing の 2 Pod を異なるホストに配置する。各 Pod が同じ `billing` キューをポーリングし、同じ Billing DB で注文 ID とイベント ID を照合する |
| その他の処理 | スケジューラーが BFF、React、Notification、File、PostgreSQL、LocalStack の配置先を選ぶ |

必須の Pod anti-affinity を使うため、配置可能なホストが 1 台だけになると、一部の Pod は `Pending` になる。PostgreSQL は 1 Pod と 2 GiB の PVC、LocalStack は 1 Pod とメモリ上のデータを使用する。ホスト停止時には、そのホストにある単一インスタンスのサービスも影響を受ける。[配置ルール](../../infrastructure/kubernetes/apps/kustomization.yaml)・[Kubernetes の Pod 間の配置制約](https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/#inter-pod-affinity-and-anti-affinity)

## 配布用イメージをまとめる

以降はリポジトリ内の Makefile があるディレクトリから Bash で操作する。ビルド用マシンに Docker Engine と Buildx を用意する。Docker は `docker image save --platform` に対応する API 1.48 以降が必要。例は全ノードが Linux amd64 の場合。4 イメージをまとめて配布するので、アプリ専用レジストリは不要。[Docker のプラットフォーム指定](https://docs.docker.com/reference/cli/docker/image/save/#platform)

```bash
export LAB_TAG=v1
bash scripts/k8s.sh pack /tmp/dsl-v1.tar
```

アーカイブには既存の Dockerfile からビルドした Python ランタイムとフロントエンド、PostgreSQL 16.4、LocalStack 3.8.1 が入る。更新時はタグとファイル名を `v2` などに変え、全ノードに配布してから同じ `LAB_TAG` で再配備する。アプリはノードに読み込んだイメージを使う。

## 別々のホストで起動する（K3s）

例では専用のプライベートネットワークにある Linux 2 台を使う。`lab-a`（192.168.10.11）はサーバー兼ワーカー、`lab-b` はエージェントにする。制御プレーンは `lab-a` にあるため、このホストの停止中は新規 Pod の配置や kubectl での管理も止まる。ホスト名と IP は環境に合わせて読み替える。すでに Pod を配置できる 2 ノード以上の K3s と既定の StorageClass があれば、手順 4 から始める。

1. ノード間の通信を準備する。既定の Flannel VXLAN では、サーバーへの TCP 6443、ノード間の UDP 8472 とメトリクス用 TCP 10250 をプライベートネットワーク内で許可する。アプリ用ポートは操作端末のループバックに転送する。[K3s のネットワーク要件](https://docs.k3s.io/installation/requirements#networking)
2. 新規構築の場合は `lab-a` で次を実行する。K3s 標準の Traefik と ServiceLB はこの演習では使わない。[K3s の構築手順](https://docs.k3s.io/quick-start)

   ```bash
   curl -fsSL https://get.k3s.io -o /tmp/install-k3s.sh
   sudo sh /tmp/install-k3s.sh server --disable=traefik --disable=servicelb
   sudo k3s kubectl get nodes
   ```

3. `lab-a` の `/var/lib/rancher/k3s/server/node-token` を SSH などで `lab-b` の root 専用ファイル `/etc/rancher/k3s/lab-token` に安全に転送する。次は `lab-b` で実行する。両ホストの K3s バージョンは揃える。[K3s エージェントの設定](https://docs.k3s.io/cli/agent)

   ```bash
   curl -fsSL https://get.k3s.io -o /tmp/install-k3s.sh
   sudo sh /tmp/install-k3s.sh agent --server https://192.168.10.11:6443 \
     --token-file /etc/rancher/k3s/lab-token
   ```

4. ビルド用マシンから全ノードへアーカイブを転送する。

   ```bash
   scp /tmp/dsl-v1.tar lab-a:/tmp/dsl-v1.tar
   scp /tmp/dsl-v1.tar lab-b:/tmp/dsl-v1.tar
   ```

   各ノードで次を実行する。ノードを追加したときも同じアーカイブを読み込む。[K3s のイメージ配布](https://docs.k3s.io/add-ons/import-images)

   ```bash
   sudo k3s ctr images import /tmp/dsl-v1.tar
   sudo k3s ctr images list --quiet
   ```

5. 操作端末にリポジトリ、Python 3、kubectl を用意する。`lab-a` の `/etc/rancher/k3s/k3s.yaml` を端末の Git 管理外の専用ファイルに権限 600 でコピーする。管理者権限を持つため所有者だけが読めるようにする。コピーの `server` を `https://192.168.10.11:6443` に変更する。[K3s のクラスター接続](https://docs.k3s.io/cluster-access)

   ```bash
   export KUBECONFIG="$HOME/.kube/dsl-lab.yaml"
   kubectl config get-contexts
   export LAB_CONTEXT=default
   export LAB_TAG=v1
   kubectl --context "$LAB_CONTEXT" get nodes -o wide
   kubectl --context "$LAB_CONTEXT" get storageclass
   ```

   `LAB_CONTEXT` は上で確認したラボ専用のコンテキスト名に合わせる。異なるホスト名の 2 台が `Ready` で、既定の StorageClass があることを確認し、[共通の配備手順](#配備と動作確認) に進む。

## kind

PC 1 台で予行演習する場合は Docker と kind、kubectl、Python 3 を使う。検証環境は kind v0.30.0、Kubernetes v1.34.0、kubectl v1.34.1。制御ノード 1 台とワーカー 2 台が同じ PC 内の Docker コンテナとして動く。物理ホストの障害範囲は共有する。[kind の操作ガイド](https://kind.sigs.k8s.io/docs/user/quick-start/)

```bash
mkdir -p "$HOME/.kube"
export KUBECONFIG="$HOME/.kube/dsl-kind.yaml"
export LAB_CONTEXT=kind-dsl
export LAB_TAG=v1
kind create cluster --name dsl --config infrastructure/kubernetes/kind.yaml --wait 120s
kind load image-archive /tmp/dsl-v1.tar --name dsl
kubectl --context "$LAB_CONTEXT" get nodes -o wide
```

## 配備と動作確認

```bash
bash scripts/k8s.sh deploy
bash scripts/k8s.sh seed
bash scripts/k8s.sh forward
```

`deploy` は PostgreSQL と LocalStack の起動を待ち、初期化 Job で DB とロールを準備し、各サービスの Alembic と AWS エミュレーターの初期化を実行する。Job 成功後にアプリを配備し、Pod の配置と依存先 8 件を検査する。初期化と seed は既存データを保って再実行できる。

`forward` の実行中、[ダッシュボード](http://127.0.0.1:15173) と [依存先の状態](http://127.0.0.1:15173/api/health/ready) を開ける。ファイル取得用の署名 URL は `127.0.0.1:14566` を使用する。Ctrl+C で両方の転送を終了する。各 Service はクラスター内部から到達できるため、演習用の障害操作や固定の DB 資格情報は専用クラスターで扱う。

別ターミナルでも同じ `KUBECONFIG` と `LAB_CONTEXT` を設定し、次を実行する。

```bash
bash scripts/k8s.sh check
kubectl --context "$LAB_CONTEXT" -n dsl-lab logs -l app=billing-service --prefix --follow
```

1. `check` が出力する `NODE` 列で、Billing が別ノードに 1 Pod ずつ、Order と Inventory も別ノードにあることを確認する。
2. 「注文・請求・通知」で複数件注文する。ログの `"operation": "billing"` を探し、Pod 名と `event_id` を照合する。SQS の競合受信なので、分担数は注文ごとに変わる。
3. 注文が `completed` になり、注文ごとに請求が 1 件、請求完了通知が 1 件あることを確認する。「ファイル管理」で PDF を開く。

## 復旧と再配備

- Billing の 2 Pod を 1 つずつ入れ替える演習では、`kubectl --context "$LAB_CONTEXT" -n dsl-lab rollout restart deployment/billing-service` を実行し、`kubectl --context "$LAB_CONTEXT" -n dsl-lab rollout status deployment/billing-service` で完了を待つ。入れ替え中も注文し、復旧後に `check` で分散を確認する。通常の終了猶予中に処理が完了することもある。
- `ErrImageNeverPull` のときは、配置先のノードに読み込んだイメージ名と `LAB_TAG` を照合する。`Pending` なら `kubectl --context "$LAB_CONTEXT" -n dsl-lab describe pod <Pod名>` の Events で、配置制約や PVC の割り当てを確認する。
- PostgreSQL のデータは PVC に残る。ローカルストレージを使う場合は保存先のノードに依存する。LocalStack の再起動で S3 のファイルや SQS のメッセージが消えた場合は、`deploy` でキューと購読を再作成する。以前の請求書や処理待ちメッセージは復元できないため、新しい演習注文を使う。
- 画面や LocalStack の Pod が入れ替わりポート転送が切れた場合は `forward` を再実行する。
