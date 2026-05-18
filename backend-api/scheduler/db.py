"""
scheduler/db.py
Async SQLAlchemy engine and session factory.
"""

from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncGenerator
import logging
import re

from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from scheduler.config import settings

logger = logging.getLogger("scheduler.db")

engine = create_async_engine(
    settings.database_url,
    pool_size=5,
    max_overflow=10,
    pool_pre_ping=True,
    echo=False,
    connect_args={"ssl": "require"} if settings.db_ssl else {},
)

async_session_factory = async_sessionmaker(
    engine, class_=AsyncSession, expire_on_commit=False
)


@asynccontextmanager
async def get_session() -> AsyncGenerator[AsyncSession, None]:
    async with async_session_factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


async def dispose_engine() -> None:
    await engine.dispose()


# ── Auto-migration for alert framework tables ─────────────
MIGRATIONS_DIR = Path(__file__).parent / "migrations"

_REQUIRED_ALERT_TABLES = {
    'alert_dashboard_configs', 'alert_metric_definitions', 'alert_configs',
    'alert_channel_configs', 'alert_app_project_mapping',
    'alert_notification_log', 'alert_conditions', 'user_profiles',
}

_REQUIRED_ALERT_VIEWS = {
    'v_code_quality_summary', 'v_snyk_open_vulns', 'v_code_quality_by_app',
    'v_alert_history', 'v_reliability_rating_by_app',
    'v_maintainability_rating_by_app', 'v_high_severity_defects_by_app',
    'v_overall_quality_rating_by_app',
}


async def _check_alert_schema_exists(conn) -> bool:
    """
    Return True if all required alert tables and views already exist.
    When they do, we skip migrations to avoid ownership conflicts
    (tables/views may have been created by a different DB user).
    """
    existing_tables = {
        r['tablename'] for r in await conn.fetch(
            "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
        )
    }
    existing_views = {
        r['viewname'] for r in await conn.fetch(
            "SELECT viewname FROM pg_views WHERE schemaname = 'public'"
        )
    }
    missing_tables = _REQUIRED_ALERT_TABLES - existing_tables
    missing_views = _REQUIRED_ALERT_VIEWS - existing_views

    if missing_tables:
        logger.info("[auto-migrate] Missing tables: %s", ', '.join(sorted(missing_tables)))
    if missing_views:
        logger.info("[auto-migrate] Missing views: %s", ', '.join(sorted(missing_views)))

    return not missing_tables and not missing_views


async def ensure_alert_tables() -> None:
    """
    Auto-migration: run all alert migration SQL files on startup ONLY if
    required tables/views are missing.  If the schema already exists
    (created by any DB user), migrations are skipped entirely to avoid
    ownership conflicts.

    For fresh environments, all tables, views, indexes, triggers, and
    seed data are created from scratch.

    Uses asyncpg directly (not SQLAlchemy) because:
      - SQLAlchemy text() treats ':word' as bind parameters (breaks JSON like
        '{"outlook":true}' which has ':true')
      - SQLAlchemy can't execute multi-statement SQL in a single call
      - asyncpg.execute() handles both natively
    """
    import asyncpg

    migration_files = sorted(MIGRATIONS_DIR.glob("*.sql"))
    if not migration_files:
        logger.warning("[auto-migrate] No migration files found in %s", MIGRATIONS_DIR)
        return

    # Connect directly via asyncpg, bypassing SQLAlchemy
    # asyncpg doesn't accept sslmode as query param — strip it and pass ssl separately
    dsn = settings.database_url.replace("+asyncpg", "")
    dsn = re.sub(r'[?&]sslmode=[^&]*', '', dsn)
    conn = await asyncpg.connect(dsn, ssl='require' if settings.db_ssl else False)
    try:
        # If all tables and views already exist, skip migrations entirely.
        # This avoids ownership conflicts when tables were created by a
        # different DB user (e.g. created by 'chandra', running as 'svc_annot_dev').
        if await _check_alert_schema_exists(conn):
            logger.info("[auto-migrate] All alert tables and views already exist — skipping migrations")
            return

        logger.info("[auto-migrate] Running %d alert migration files...", len(migration_files))

        for mig_file in migration_files:
            try:
                sql = mig_file.read_text()
                # Strip standalone BEGIN/COMMIT — asyncpg runs each
                # execute() in an implicit transaction already.
                sql = re.sub(r'(?m)^\s*BEGIN\s*;\s*$', '', sql)
                sql = re.sub(r'(?m)^\s*COMMIT\s*;\s*$', '', sql)
                # Drop views before CREATE OR REPLACE to handle column
                # changes (PG can't drop cols via CREATE OR REPLACE VIEW).
                sql = re.sub(
                    r'CREATE\s+OR\s+REPLACE\s+VIEW\s+(\S+)',
                    r'DROP VIEW IF EXISTS \1; CREATE OR REPLACE VIEW \1',
                    sql,
                )
                await conn.execute(sql)
                logger.info("[auto-migrate] Applied %s", mig_file.name)
            except Exception as exc:
                logger.error("[auto-migrate] Failed on %s: %s", mig_file.name, str(exc)[:200])
                raise RuntimeError(
                    f"Alert auto-migration failed on {mig_file.name}. "
                    "Run migration SQL files manually: scheduler/migrations/"
                ) from exc
    finally:
        await conn.close()


# ── Auto-migration for Silverfort tables ─────────────────────
_REQUIRED_SF_TABLES = {
    'silverfort_sync_runs', 'silverfort_service_accounts',
    'silverfort_policies', 'silverfort_incidents', 'silverfort_summary',
    'silverfort_server_compliance',
}

SILVERFORT_SCHEMA_FILE = Path(__file__).parent / "handlers" / "silverfort_schema.sql"


async def ensure_silverfort_tables() -> None:
    """Auto-create Silverfort tables on startup if they don't exist."""
    import asyncpg

    dsn = settings.database_url.replace("+asyncpg", "")
    dsn = re.sub(r'[?&]sslmode=[^&]*', '', dsn)
    conn = await asyncpg.connect(dsn, ssl='require' if settings.db_ssl else False)
    try:
        existing = {
            r['tablename'] for r in await conn.fetch(
                "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
            )
        }
        missing = _REQUIRED_SF_TABLES - existing
        if not missing:
            logger.info("[auto-migrate] All Silverfort tables already exist — skipping")
            return

        logger.info("[auto-migrate] Missing Silverfort tables: %s", ', '.join(sorted(missing)))

        if not SILVERFORT_SCHEMA_FILE.exists():
            logger.error("[auto-migrate] Silverfort schema file not found: %s", SILVERFORT_SCHEMA_FILE)
            return

        sql = SILVERFORT_SCHEMA_FILE.read_text()
        # Strip DO $$ exception blocks (asyncpg can't run anonymous code blocks with enum creation)
        # Use the _SCHEMA_DDL from silverfort_sync.py instead for TEXT-based columns
        from scheduler.handlers.silverfort_sync import _SCHEMA_DDL, _SCHEMA_INDEXES, _REFRESH_FUNCTION
        await conn.execute(_SCHEMA_DDL)
        await conn.execute(_SCHEMA_INDEXES)
        await conn.execute(_REFRESH_FUNCTION)
        logger.info("[auto-migrate] Silverfort schema created successfully (6 tables)")
    except Exception as exc:
        logger.error("[auto-migrate] Silverfort schema creation failed: %s", str(exc)[:300])
    finally:
        await conn.close()

    logger.info("[auto-migrate] All alert migrations applied successfully")
