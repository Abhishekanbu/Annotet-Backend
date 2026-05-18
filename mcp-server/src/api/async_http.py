#!/usr/bin/env python3
"""
Async HTTP Client - Non-blocking HTTP requests for asyncio event loop
======================================================================

Provides async HTTP methods to prevent blocking the asyncio event loop.
When synchronous HTTP calls (requests.request) are made inside async handlers,
they block the entire event loop, causing SSE heartbeats to fail and
504 Gateway Timeouts.

Usage:
    from api.async_http import AsyncHTTPClient

    # In async context
    data = await AsyncHTTPClient.request(
        method="GET",
        url="https://api.example.com/data",
        headers={"Authorization": "Bearer token"},
        timeout=30
    )

    # Cleanup on shutdown
    await AsyncHTTPClient.close()
"""

import logging
import ssl
from typing import Dict, Optional, Any

import aiohttp
import certifi

logger = logging.getLogger(__name__)


class AsyncHTTPClient:
    """
    Shared async HTTP session with connection pooling.

    Uses a singleton pattern for the aiohttp ClientSession to:
    - Reuse TCP connections across requests (connection pooling)
    - Avoid creating new sessions for every request
    - Provide consistent timeout and retry behavior

    Thread Safety:
        This client is designed for use within a single asyncio event loop.
        For multi-worker deployments, each worker gets its own session.
    """

    _session: Optional[aiohttp.ClientSession] = None

    @classmethod
    async def get_session(cls) -> aiohttp.ClientSession:
        """
        Get or create the shared aiohttp session.

        Returns:
            aiohttp.ClientSession with connection pooling configured
        """
        if cls._session is None or cls._session.closed:
            # Configure timeouts
            timeout = aiohttp.ClientTimeout(
                total=60,      # Total request timeout
                connect=10,    # Connection timeout
                sock_read=30   # Socket read timeout
            )

            # Create SSL context with certifi certificates
            ssl_context = ssl.create_default_context(cafile=certifi.where())

            # Configure connection pooling with SSL context
            connector = aiohttp.TCPConnector(
                limit=100,           # Max total connections
                limit_per_host=20,   # Max connections per host
                ttl_dns_cache=300,   # DNS cache TTL (5 minutes)
                enable_cleanup_closed=True,
                ssl=ssl_context
            )

            cls._session = aiohttp.ClientSession(
                timeout=timeout,
                connector=connector
            )
            logger.info("AsyncHTTPClient session created with connection pooling")

        return cls._session

    @classmethod
    async def close(cls) -> None:
        """
        Close the shared session.

        Call this during application shutdown to cleanly close connections.
        """
        if cls._session and not cls._session.closed:
            await cls._session.close()
            cls._session = None
            logger.info("AsyncHTTPClient session closed")

    @classmethod
    async def request(
        cls,
        method: str,
        url: str,
        headers: Optional[Dict] = None,
        params: Optional[Dict] = None,
        json: Optional[Dict] = None,
        data: Optional[Any] = None,
        timeout: Optional[float] = None
    ) -> Dict[str, Any]:
        """
        Make an async HTTP request.

        This method does NOT block the event loop, unlike requests.request().

        Args:
            method: HTTP method (GET, POST, PUT, DELETE, etc.)
            url: Full URL to request
            headers: Optional request headers
            params: Optional query parameters
            json: Optional JSON body (for POST/PUT)
            data: Optional form data (for POST/PUT)
            timeout: Optional request timeout override (seconds)

        Returns:
            Parsed JSON response as dict

        Raises:
            aiohttp.ClientError: On HTTP errors (status >= 400)
            asyncio.TimeoutError: On timeout
        """
        session = await cls.get_session()

        # Build request kwargs
        request_kwargs = {
            "method": method,
            "url": url,
            "headers": headers,
            "params": params,
        }

        if json is not None:
            request_kwargs["json"] = json
        if data is not None:
            request_kwargs["data"] = data
        if timeout is not None:
            request_kwargs["timeout"] = aiohttp.ClientTimeout(total=timeout)

        async with session.request(**request_kwargs) as response:
            response.raise_for_status()
            return await response.json()

    @classmethod
    async def request_with_retry(
        cls,
        method: str,
        url: str,
        headers: Optional[Dict] = None,
        params: Optional[Dict] = None,
        json: Optional[Dict] = None,
        timeout: Optional[float] = None,
        max_retries: int = 3
    ) -> Dict[str, Any]:
        """
        Make an async HTTP request with retry logic.

        Uses exponential backoff for transient errors.

        Args:
            method: HTTP method
            url: Full URL to request
            headers: Optional request headers
            params: Optional query parameters
            json: Optional JSON body
            timeout: Optional request timeout override
            max_retries: Maximum retry attempts (default: 3)

        Returns:
            Parsed JSON response as dict

        Raises:
            aiohttp.ClientError: After max retries exhausted
        """
        import asyncio

        last_error = None

        for attempt in range(max_retries):
            try:
                return await cls.request(
                    method=method,
                    url=url,
                    headers=headers,
                    params=params,
                    json=json,
                    timeout=timeout
                )
            except (aiohttp.ClientError, asyncio.TimeoutError) as e:
                last_error = e

                # 🔥 Check if error is retryable
                should_retry = True
                if isinstance(e, aiohttp.ClientResponseError):
                    # Don't retry client errors (4xx except 429 rate limiting)
                    if 400 <= e.status < 500 and e.status != 429:
                        should_retry = False
                        logger.error(f"Non-retryable client error (status {e.status}): {e}")

                if should_retry and attempt < max_retries - 1:
                    wait_time = 2 ** attempt  # 1s, 2s, 4s
                    logger.warning(
                        f"Async request failed (attempt {attempt + 1}/{max_retries}): {e}. "
                        f"Retrying in {wait_time}s..."
                    )
                    await asyncio.sleep(wait_time)
                else:
                    if not should_retry:
                        logger.error(f"Async request failed with non-retryable error: {e}")
                    else:
                        logger.error(f"Async request failed after {max_retries} attempts: {e}")
                    break  # 🔥 Exit retry loop immediately for non-retryable errors

        raise last_error
