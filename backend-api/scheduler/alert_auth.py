"""
alert_auth.py
AnnoPulse — Authentication Dependency

Provides get_current_user(), a FastAPI Depends() that returns
the authenticated UserProfile for the current request.

Auth flow:
  1. Browser sends Okta JWT as Authorization: Bearer <token>
  2. Kong API Gateway validates the JWT signature
  3. Hono.js proxy (schedulerApi.ts) decodes the JWT, extracts email
  4. Hono forwards the request to this FastAPI server with:
       X-User-ID: <user email from JWT>
  5. This dependency reads X-User-ID (trusted — internal Docker network)

For local dev / Postman testing, pass X-User-ID directly.
"""

from __future__ import annotations

import logging
from typing import AsyncGenerator

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from .alert_models import UserProfile
from .alert_repository import AlertRepository
from .db import get_session

logger = logging.getLogger(__name__)


async def _get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI-compatible async generator dependency wrapping get_session()."""
    async with get_session() as session:
        yield session


async def get_current_user(
    request: Request,
    session: AsyncSession = Depends(_get_db_session),
) -> UserProfile:
    """
    Resolve the authenticated user for the current request.

    The X-User-ID header is set by the Hono.js proxy layer
    (schedulerApi.ts) which extracts the user's email from the
    Okta JWT already validated by Kong.  On the internal Docker
    network this header is trusted.

    For local dev / curl / Postman, pass X-User-ID manually.
    """
    user_id: str | None = request.headers.get("X-User-ID")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Not authenticated — X-User-ID header missing",
            headers={"WWW-Authenticate": "Bearer"},
        )

    repo    = AlertRepository(session)
    profile = await repo.get_user_profile(user_id)

    if not profile:
        # First-time login: create a minimal profile row.
        # display_name = email for now; user can update via PUT /alerts/profile
        profile = await repo.upsert_user_profile(
            UserProfile(user_id=user_id, display_name=user_id, email=user_id)
        )
        logger.info("Auto-created user_profile for new user %s", user_id)

    return profile


# Convenience alias for endpoints that only need the user_id string
async def get_current_user_id(
    profile: UserProfile = Depends(get_current_user),
) -> str:
    return profile.user_id
