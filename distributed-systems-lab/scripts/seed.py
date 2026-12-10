"""既存 SKU とユーザーが変更した在庫は保存する。"""

import httpx

for sku, name, stock in [
    ("LAB-KEY", "メカニカルキーボード", 12),
    ("LAB-HUB", "USB-C ハブ", 24),
    ("LAB-NOTE", "実験ノート", 40),
]:
    response = httpx.post(
        "http://127.0.0.1:8000/api/products", json={"sku": sku, "name": name, "stock": stock}
    )
    if response.status_code != 409:
        response.raise_for_status()
    print(sku, response.status_code)
