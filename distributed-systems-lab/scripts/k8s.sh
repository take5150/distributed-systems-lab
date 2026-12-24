#!/usr/bin/env bash
# リポジトリの Makefile と同じディレクトリから実行する。
set -euo pipefail

manifests=infrastructure/kubernetes
tag=${LAB_TAG:-v1}
if [[ ! $tag =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]]; then
    echo "LAB_TAG に Docker イメージのタグを指定してください" >&2
    exit 1
fi

pack() {
    local archive=$1
    local platform=${LAB_PLATFORM:-linux/amd64}
    local runtime=dsl-lab/runtime:$tag
    local frontend=dsl-lab/frontend:$tag
    local image
    docker build --platform "$platform" -f services/api-gateway/Dockerfile -t "$runtime" .
    docker build --platform "$platform" -t "$frontend" frontend
    for image in postgres:16.4 localstack/localstack:3.8.1; do
        docker image inspect --platform "$platform" "$image" >/dev/null 2>&1 ||
            docker pull --platform "$platform" "$image"
    done
    # ノードで未取得の別アーキテクチャを containerd が参照しないよう、対象を限定する。
    docker image save --platform "$platform" -o "$archive" "$runtime" "$frontend" \
        postgres:16.4 localstack/localstack:3.8.1
}

labctl() {
    kubectl --context "$LAB_CONTEXT" --namespace dsl-lab "$@"
}

set_tag() {
    sed -E "s|(image: dsl-lab/[a-z]+:)lab$|\1$tag|"
}

check() {
    labctl get pods -o wide
    # Pod 置換中の古いインスタンスを除き、稼働中の配置を検査する。
    labctl get pods -o json | python3 -c '
import json, sys
ready = {}
for pod in json.load(sys.stdin)["items"]:
    if pod["metadata"].get("deletionTimestamp"):
        continue
    conditions = pod["status"].get("conditions", [])
    if any(c["type"] == "Ready" and c["status"] == "True" for c in conditions):
        app = pod["metadata"]["labels"].get("app")
        ready.setdefault(app, set()).add(pod["spec"]["nodeName"])
billing = ready.get("billing-service", set())
order = ready.get("order-service", set())
inventory = ready.get("inventory-service", set())
if len(billing) < 2 or not order or not inventory or order & inventory:
    sys.exit("Billing の複数ノード配置、または Order と Inventory の分離を確認できません")
'
    # 実際の画面と同じプロキシ経由で BFF → gRPC とローカル AWS を検査する。
    labctl exec deployment/api-gateway -- python -c '
import httpx, time
for _ in range(30):
    try:
        response = httpx.get("http://frontend:5173/api/health/ready", timeout=10)
        if response.is_success and response.json()["status"] == "ready":
            print(response.text)
            break
        error = response.text
    except httpx.HTTPError as exc:
        error = str(exc)
    time.sleep(2)
else:
    raise SystemExit(error)
'
}

deploy() {
    labctl apply -f "$manifests/namespace.yaml"
    labctl apply -k "$manifests/data"
    labctl rollout status deployment/postgres deployment/localstack --timeout=4m

    local job
    job=$(set_tag < "$manifests/init.yaml" | labctl create -f - -o name)
    if ! labctl wait --for=condition=complete "$job" --timeout=260s; then
        labctl describe "$job"
        labctl logs "$job" --all-containers --tail=30
        return 1
    fi

    kubectl kustomize "$manifests/apps" | set_tag | labctl apply -f -
    labctl rollout status deployment --timeout=4m
    check
}

forward() {
    # 署名 URL のホストとポートは File サービスの AWS_PUBLIC_PORT と合わせる。
    kubectl --context "$LAB_CONTEXT" -n dsl-lab port-forward --address 127.0.0.1 \
        service/localstack 14566:4566 &
    local aws_pid=$!
    kubectl --context "$LAB_CONTEXT" -n dsl-lab port-forward --address 127.0.0.1 \
        service/frontend 15173:5173 &
    local web_pid=$!
    trap "kill $aws_pid $web_pid 2>/dev/null || true" EXIT
    wait -n "$aws_pid" "$web_pid"
}

if [[ ${1:-} == pack ]]; then
    pack "${2:?出力する tar ファイルのパスを指定してください}"
    exit
fi
: "${LAB_CONTEXT:?kubectl config get-contexts で確認したラボのコンテキストを指定してください}"
case ${1:-} in
    deploy) deploy ;;
    check) check ;;
    seed) labctl exec deployment/api-gateway -- python scripts/seed.py ;;
    forward) forward ;;
    *) echo "使い方: bash scripts/k8s.sh pack ARCHIVE | deploy | check | seed | forward" >&2; exit 1 ;;
esac
