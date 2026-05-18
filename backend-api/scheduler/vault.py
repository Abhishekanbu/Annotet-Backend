"""
scheduler/vault.py
Resolves vault:// secret paths to actual credential values.

Stub implementation for development. Replace with your vault client
(HashiCorp Vault, AWS Secrets Manager, GCP Secret Manager, etc.)
"""

from __future__ import annotations

import logging
import os

logger = logging.getLogger("scheduler.vault")

# Dev-mode: allow overriding secrets via env vars
# e.g. VAULT_SECRET_qualys_bearer=Bearer abc123
_ENV_PREFIX = "VAULT_SECRET_"


async def resolve_secret(vault_path: str) -> str | None:
    """
    Resolve a vault path like 'vault://secrets/annopulse/qualys-bearer'
    to the actual secret value.

    In production, replace this with an actual vault client call.
    In development, falls back to environment variables.
    """
    if not vault_path:
        return None

    # Strip the vault:// prefix and convert to env-friendly key
    # vault://secrets/annopulse/qualys-bearer → qualys_bearer
    key = vault_path.split("/")[-1].replace("-", "_")
    env_key = f"{_ENV_PREFIX}{key}"

    # Check env var first (dev override)
    env_val = os.environ.get(env_key)
    if env_val:
        logger.debug("Resolved %s from env var %s", vault_path, env_key)
        return env_val

    # TODO: Replace with actual vault client
    # Example with hvac (HashiCorp Vault):
    #
    # import hvac
    # client = hvac.Client(url=settings.vault_addr, token=settings.vault_token)
    # secret = client.secrets.kv.v2.read_secret_version(path=path)
    # return secret["data"]["data"]["value"]

    logger.warning(
        "Could not resolve vault path: %s (set %s for dev mode)",
        vault_path, env_key,
    )
    return None
