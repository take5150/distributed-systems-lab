"""演習で読む関数だけを、実行イメージ内のソースと行番号から取り出す。"""

import ast
from functools import cache
from pathlib import Path


LESSONS = {
    "services/api-gateway/app/business.py": ["create_order", "orders"],
    "services/order-service/server.py": [
        "Create",
        "reserve_pending",
        "transition",
        "on_result",
        "workers",
        "project",
        "ApplyEvent",
        "apply_projection",
        "Projection",
    ],
    "shared/events.py": ["enqueue", "relay", "publish", "consume"],
    "services/billing-service/server.py": ["bill"],
    "services/inventory-service/server.py": ["settle"],
    "services/notification-service/server.py": ["notify"],
}


@cache
def lesson_sources() -> dict:
    root = Path(__file__).resolve().parents[3]
    snippets = {}
    for path, names in LESSONS.items():
        source = (root / path).read_text(encoding="utf-8")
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
