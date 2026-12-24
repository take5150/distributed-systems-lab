"""演習で読む関数だけを、実行イメージ内のソースと行番号から取り出す。"""

import ast
from functools import cache
from pathlib import Path


LESSONS = {
    "services/api-gateway/app/business.py": ["create_order", "orders"],
    "services/order-service/server.py": [
        "Create",
        "reserve_pending",
        "ClaimBilling",
        "transition",
        "on_result",
        "workers",
        "project",
        "ApplyEvent",
        "apply_projection",
        "Projection",
    ],
    "shared/events.py": ["event", "enqueue", "relay", "publish", "consume"],
    "services/billing-service/server.py": ["bill", "put_once"],
    "services/inventory-service/server.py": ["Reserve", "Release", "settle"],
    "services/notification-service/server.py": ["notify"],
    "services/file-service/server.py": ["record_events"],
    "infrastructure/localstack/bootstrap.py": ["configure"],
}


@cache
def lesson_sources() -> dict:
    root = Path(__file__).resolve().parents[3]
    snippets = {}
    for path, names in LESSONS.items():
        source_path = root / path
        if path == "infrastructure/localstack/bootstrap.py" and not source_path.is_file():
            # Dockerfile は LocalStack のモジュールを infra パッケージに配置する。
            source_path = root / "infra/bootstrap.py"
        source = source_path.read_text(encoding="utf-8")
        lines = source.splitlines()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.FunctionDef) and node.name in names:
                start = node.decorator_list[0].lineno if node.decorator_list else node.lineno
                snippets[node.name] = {
                    "file": path,
                    "line": start,
                    "code": "\n".join(lines[start - 1 : node.end_lineno]),
                }
    return snippets
