from uuid import uuid4

import httpx

import os


def test_frontend_to_postgres():
    sku = "TEST-" + uuid4().hex[:12].upper()
    path = "/api/products/" + sku
    product = {"sku": sku, "name": "結合テスト", "stock": 4}
    with httpx.Client(base_url="http://frontend:5173", headers={"X-Correlation-ID": sku}) as web:
        assert 'lang="ja"' in web.get("/").text
        assert web.get("/api/health/live").json() == {"status": "up"}
        assert set(web.get("/api/health/ready").json()["checks"].values()) == {"up"}
        assert web.get("/docs").is_success
        assert web.get("/swagger-assets/swagger-ui-bundle.js").is_success
        created = web.post("/api/products", json=product)
        assert created.status_code == 201
        try:
            assert created.headers["x-correlation-id"] == sku
            assert created.headers["location"] == path
            assert web.post("/api/products", json=product).status_code == 409
            assert web.get(path).json() == product
            assert product in web.get("/api/products").json()
            assert web.put(path, json={"name": "更新済", "stock": 8}).json()["name"] == "更新済"
            assert web.patch(path, json={"stock": -1}).status_code == 422
            assert web.patch(path, json={"stock": 2}).json()["stock"] == 2
            assert web.get(path).json()["stock"] == 2
        finally:
            assert web.delete(path).status_code == 204
        assert web.get(path).status_code == 404


def test_dashboard_reads_real_resources():
    data = httpx.get("http://frontend:5173/api/resources").json()
    assert "dsl-invoices" in data["buckets"]
    assert "dsl-events" in data["topics"]
    queues = {q["name"]: q for q in data["queues"]}
    assert {"billing", "notification", "file-events", "lab.fifo", "billing-dlq"} <= queues.keys()
    assert queues["billing"]["in_flight"] >= 0


def test_gateway_has_no_database_credentials():
    assert "DATABASE_URL" not in os.environ
