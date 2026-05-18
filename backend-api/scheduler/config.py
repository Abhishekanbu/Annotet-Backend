"""
scheduler/config.py
App settings via pydantic-settings. Reads from env vars / .env file.
"""

import os
from pathlib import Path
from dotenv import load_dotenv
from pydantic_settings import BaseSettings
from pydantic import computed_field

# Load .env into os.environ so all handlers (umbrella_sync, snyk_sync, etc.)
# that read os.environ.get() directly will pick up API keys and DB creds.
_env_path = Path(__file__).resolve().parent.parent / ".env"
if _env_path.exists():
    load_dotenv(_env_path, override=False)


class Settings(BaseSettings):
    # ── Database (reuses existing shared DB vars from .env) ──
    db_host: str                        # DB_HOST
    db_port: int                        # DB_PORT
    db_name: str                        # DB_NAME
    data_db_user: str                   # DATA_DB_USER
    data_db_password: str               # DATA_DB_PASSWORD
    db_ssl: bool = True                 # DB_SSL (default: SSL on for RDS)

    @computed_field
    @property
    def database_url(self) -> str:
        from urllib.parse import quote_plus
        base = (
            f"postgresql+asyncpg://{self.data_db_user}:"
            f"{quote_plus(self.data_db_password)}@"
            f"{self.db_host}:{self.db_port}/{self.db_name}"
        )
        return base

    # ── Scheduler tuning ──
    config_sync_interval_sec: int = 60
    job_timeout_sec: int = 600
    daily_run_hour: int = 11              # 11:00 UTC = 06:00 EST
    daily_run_minute: int = 0
    misfire_grace_sec: int = 900

    # ── HTTP client defaults ──
    http_timeout_sec: int = 120
    http_max_retries: int = 2
    http_retry_backoff_sec: float = 2.0

    # ── Vault (optional — not yet integrated) ──
    vault_addr: str = ""                # VAULT_ADDR
    vault_token: str = ""              # VAULT_TOKEN

    # ── Observability ──
    log_level: str = "INFO"
    log_format: str = "%(asctime)s [%(levelname)s] %(name)s: %(message)s"

    model_config = {"env_file": ".env", "extra": "ignore"}


settings = Settings()
