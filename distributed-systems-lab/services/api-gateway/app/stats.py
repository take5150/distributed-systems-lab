from threading import Lock
from prometheus_client import Counter

http_responses = Counter("lab_http_responses", "HTTP responses", ["status_class"])


class HttpStats:
    def __init__(self):
        self.lock = Lock()
        self.ok = self.errors = self.total_time = 0

    def add(self, code: int, seconds: float):
        http_responses.labels(str(code // 100) + "xx").inc()
        with self.lock:
            self.ok += int(code < 400)
            self.errors += int(code >= 400)
            self.total_time += seconds

    def snapshot(self):
        with self.lock:
            return {
                "success": self.ok,
                "errors": self.errors,
                "average_ms": round(1000 * self.total_time / max(1, self.ok + self.errors), 2),
            }


http_stats = HttpStats()
