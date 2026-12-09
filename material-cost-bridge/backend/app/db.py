"""PostgreSQL storage for the planning workspace.

Same interface as MemoryStore / FileStore in workspace.py: the whole workspace is read into memory at start-up (reads
stay fast) and every change is written through to the database. A workspace action (a load, an edit, an approval, a
stage change) runs inside `atomic()`: its writes are committed together or not at all.

Schema (created on first connect; `mcb_schema` records its version):
    mcb_table   one row per input table: name, column order, when and how many rows
    mcb_row     the table's rows, one JSONB object per row ({"column": "value"}), in their original order
    mcb_doc     small JSON documents: cycle stages and history, reviews, frozen results, settings
    mcb_log     append-only logs (the audit log), one JSONB record per entry

Connection: MCB_DATABASE_URL, e.g. postgresql://user:password@host:5432/dbname (keep it in backend/.env, git-ignored).
"""

from __future__ import annotations

import json
import threading
from contextlib import contextmanager

import pandas as pd

SCHEMA_VERSION = 1
DDL = """
CREATE TABLE IF NOT EXISTS mcb_schema (version int NOT NULL);
CREATE TABLE IF NOT EXISTS mcb_table (
    name        text PRIMARY KEY,
    columns     jsonb NOT NULL,
    row_count   int NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mcb_row (
    table_name  text NOT NULL REFERENCES mcb_table(name) ON DELETE CASCADE,
    ord         int NOT NULL,
    data        jsonb NOT NULL,
    PRIMARY KEY (table_name, ord)
);
CREATE TABLE IF NOT EXISTS mcb_doc (
    name        text PRIMARY KEY,
    body        jsonb NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mcb_log (
    id          bigserial PRIMARY KEY,
    name        text NOT NULL,
    rec         jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcb_log_name ON mcb_log (name, id);
"""


def pg_connect(url: str):
    """A PostgreSQL connection that also works through a hosted pooler (e.g. Supabase): no server-side prepared
    statements (a transaction pooler does not keep them) and TCP keep-alives so an idle connection is not dropped."""
    import psycopg

    return psycopg.connect(url, autocommit=True, prepare_threshold=None,
                           keepalives=1, keepalives_idle=30, keepalives_interval=10, keepalives_count=5)


class PostgresStore:
    def __init__(self, url: str):
        import psycopg  # only needed when a database is configured

        self._psycopg = psycopg
        self.url = url
        self.conn = pg_connect(url)
        self._lock = threading.RLock()
        self._depth = 0
        with self.conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_lock(727001)")          # one start-up at a time creates the schema
            cur.execute(DDL)
            cur.execute("SELECT version FROM mcb_schema")
            if cur.fetchone() is None:
                cur.execute("INSERT INTO mcb_schema VALUES (%s)", (SCHEMA_VERSION,))
            cur.execute("SELECT pg_advisory_unlock(727001)")
        self._load()

    # ----- in-memory copy -----
    def _load(self) -> None:
        self.tables: dict[str, str] = {}
        self.docs: dict[str, object] = {}
        self.logs: dict[str, list[dict]] = {}
        with self.conn.cursor() as cur:
            cur.execute("SELECT name, columns FROM mcb_table")
            cols = dict(cur.fetchall())
            rows: dict[str, list[dict]] = {n: [] for n in cols}
            cur.execute("SELECT table_name, data FROM mcb_row ORDER BY table_name, ord")
            for n, d in cur:
                rows[n].append(d)
            for n, c in cols.items():
                self.tables[n] = pd.DataFrame(rows[n], columns=c).fillna("").to_csv(index=False)
            cur.execute("SELECT name, body FROM mcb_doc")
            self.docs = {n: b for n, b in cur.fetchall()}
            cur.execute("SELECT name, rec FROM mcb_log ORDER BY id")
            for n, r in cur:
                self.logs.setdefault(n, []).append(r)

    # ----- transactions -----
    @contextmanager
    def atomic(self):
        """Writes inside commit together; on an error they are rolled back and the memory copy is reloaded."""
        with self._lock:
            outer = self._depth == 0
            if outer:
                self.conn.execute("BEGIN")
            self._depth += 1
            try:
                yield
            except BaseException:
                self._depth -= 1
                if outer:
                    self.conn.execute("ROLLBACK")
                    self._load()
                raise
            self._depth -= 1
            if outer:
                self.conn.execute("COMMIT")

    # ----- the store interface (as MemoryStore) -----
    def clear(self) -> None:
        with self.atomic():
            self.conn.execute("TRUNCATE mcb_row, mcb_table, mcb_doc, mcb_log")
        self._load()

    def read_tables(self) -> dict[str, pd.DataFrame]:
        from app.workspace import _parse
        return {n: _parse(t) for n, t in self.tables.items()}

    def write_table(self, name: str, df: pd.DataFrame) -> None:
        df = df.astype(str)
        recs = df.to_dict(orient="records")
        with self.atomic(), self.conn.cursor() as cur:
            cur.execute("""INSERT INTO mcb_table (name, columns, row_count) VALUES (%s, %s, %s)
                           ON CONFLICT (name) DO UPDATE SET columns = EXCLUDED.columns, row_count = EXCLUDED.row_count,
                           updated_at = now()""", (name, json.dumps(list(df.columns)), len(recs)))
            cur.execute("DELETE FROM mcb_row WHERE table_name = %s", (name,))
            with cur.copy("COPY mcb_row (table_name, ord, data) FROM STDIN") as cp:
                for i, r in enumerate(recs):
                    cp.write_row((name, i, json.dumps(r)))
        self.tables[name] = df.to_csv(index=False)

    def read_doc(self, name: str, default):
        return json.loads(json.dumps(self.docs.get(name, default)))

    def write_doc(self, name: str, obj) -> None:
        body = json.dumps(obj)
        with self.atomic():
            self.conn.execute("""INSERT INTO mcb_doc (name, body) VALUES (%s, %s)
                                 ON CONFLICT (name) DO UPDATE SET body = EXCLUDED.body, updated_at = now()""", (name, body))
        self.docs[name] = json.loads(body)

    def append(self, name: str, rec: dict) -> None:
        with self.atomic():
            self.conn.execute("INSERT INTO mcb_log (name, rec) VALUES (%s, %s)", (name, json.dumps(rec)))
        self.logs.setdefault(name, []).append(json.loads(json.dumps(rec)))

    def read_log(self, name: str) -> list[dict]:
        return list(self.logs.get(name, []))
