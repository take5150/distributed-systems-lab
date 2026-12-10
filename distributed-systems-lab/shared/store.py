"""各プロセスは自分の接続文字列だけを受け取る。"""

import os
from functools import lru_cache
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection


@lru_cache
def engine():
    return create_engine(
        os.environ["DATABASE_URL"], pool_pre_ping=True, connect_args={"connect_timeout": 2}
    )


def sql(db: Connection, statement: str, **values):
    return db.execute(text(statement), values)


def lock(db: Connection, key: str) -> None:
    sql(db, "SELECT pg_advisory_xact_lock(hashtextextended(:key,0))", key=key)
