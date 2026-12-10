"""ホストから実行する観測演習。作成した注文とトレースを UI で追える形で残す。"""

import json
import os
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import uuid4

api = "http://127.0.0.1:" + os.getenv("API_PORT", "18080")


def fetch(url, method="GET", data=None, headers=None):
    req = Request(
        url,
        data=json.dumps(data).encode() if data is not None else None,
        method=method,
        headers={"Content-Type": "application/json", **(headers or {})},
    )
    with urlopen(req, timeout=10) as response:
        return json.load(response)


def main():
    trace_id = uuid4().hex
    sku = "OBS-" + trace_id[:8].upper()
    oid = "demo-" + trace_id[:12]
    fetch(api + "/api/products", "POST", {"sku": sku, "stock": 1, "name": "トレース観察用"})
    fetch(
        api + "/api/orders",
        "POST",
        {"sku": sku, "quantity": 1, "id": oid},
        {"X-Correlation-ID": oid, "traceparent": f"00-{trace_id}-1122334455667788-01"},
    )
    for _ in range(90):
        if fetch(api + "/api/orders/" + oid)["status"] == "completed":
            break
        time.sleep(1)
    else:
        raise RuntimeError("請求完了を待機中に期限超過")
    key = "invoices/" + oid + ".pdf"
    url = fetch(api + "/api/files/url?" + urlencode({"key": key}))["url"]
    with urlopen(url, timeout=5) as doc:
        assert doc.read(4) == b"%PDF"
    from urllib.error import HTTPError

    for _ in range(60):
        try:
            entries = fetch("http://127.0.0.1:16686/api/traces/" + trace_id)["data"]
            services = {
                proc["serviceName"] for entry in entries for proc in entry["processes"].values()
            }
            if {"api-gateway", "order", "inventory", "billing", "file", "notification"} <= services:
                break
        except HTTPError as exc:
            if exc.code != 404:
                raise
        time.sleep(1)
    else:
        raise RuntimeError("全サービスの Span が同一 Trace に届きませんでした")
    targets = fetch("http://127.0.0.1:19090/api/v1/targets")["data"]["activeTargets"]
    assert len(targets) == 6 and all(t["health"] == "up" for t in targets)
    panels = fetch("http://127.0.0.1:13000/api/dashboards/uid/lab-overview")["dashboard"]["panels"]
    assert len(panels) == 5
    print(
        json.dumps(
            {
                "order": oid,
                "trace": "http://127.0.0.1:16686/trace/" + trace_id,
                "services": sorted(services),
                "scrape_targets": len(targets),
                "panels": len(panels),
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
