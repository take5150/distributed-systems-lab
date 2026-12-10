.PHONY: up down logs health test seed init proto reset

up:
	docker compose up -d --build

down:
	docker compose --profile observability down

logs:
	docker compose logs -f --tail=100

health:
	docker compose ps -a
	docker compose exec -T api-gateway python -c "import httpx; r=httpx.get('http://localhost:8000/api/health/ready'); print(r.text); r.raise_for_status()"

test:
	docker compose exec -T api-gateway python -m pytest -q tests

seed:
	docker compose exec -T api-gateway python scripts/seed.py

init:
	docker compose run --rm --no-deps aws-init

proto:
	docker compose run --rm --no-deps --user "$$(id -u):$$(id -g)" -v "$$(pwd)/proto:/lab/proto" aws-init sh scripts/proto.sh

reset:
	@read -r -p 'このプロジェクトの DB・ローカル AWS データを削除します。削除するには RESET と入力: ' answer; \
	if [ "$$answer" = RESET ]; then docker compose --profile observability down --volumes; else echo '中止しました'; fi

.PHONY: observe
observe:
	OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4317 docker compose --profile observability up -d --build

.PHONY: scenarios grpc
scenarios:
	sh scripts/scenarios.sh

grpc:
	docker compose --profile tools run --rm --no-deps grpcurl -plaintext -import-path /proto -proto lab.proto inventory-service:50051 lab.v1.Inventory/List
