import asyncio
import logging
from time import time, sleep
from typing import Dict, Any, Optional, Tuple
from click import Option
import requests
from requests.auth import HTTPBasicAuth

logger = logging.getLogger(__name__)


class BaseAPIClient:
    """Base class for API clients with common HTTP functionality."""

    RATE_LIMIT_DELAY = 60  # Default rate limit (can be overridden by subclasses)

    def __init__(self, api_key: str, timeout: int = 10, max_retries: int = 2):
        """
        Initialize the base API client.

        Args:
            api_key: API key for authentication
            timeout: Request timeout in seconds
            max_retries: Maximum number of retries for failed requests
        """
        if not api_key:
            raise ValueError("API key is required")

        self.api_key = api_key
        self.timeout = timeout
        self.max_retries = max_retries
        self.last_request_time = 0

    def _handle_rate_limit(self):
        """Ensure we respect rate limits."""
        elapsed = time() - self.last_request_time
        if elapsed < self.RATE_LIMIT_DELAY:
            sleep_time = self.RATE_LIMIT_DELAY - elapsed
            logger.info(f"Rate limit reached. Sleeping for {sleep_time:.1f} seconds")
            sleep(sleep_time)

    def _make_request(
        self,
        method: str,
        url: str,
        headers: Optional[Dict] = None,
        params: Optional[Dict] = None,
        json_data: Optional[Dict] = None,
        authentication: Optional[HTTPBasicAuth] = None
    ) -> Optional[Dict[str, Any]]:
        """
        Generic request handler with retry logic.

        Args:
            method: HTTP method ('GET', 'POST', etc.)
            url: Endpoint URL
            headers: Request headers
            params: Query parameters
            json_data: Request body for POST/PUT requests

        Returns:
            Parsed JSON response or None if request fails
        """
        #self._handle_rate_limit()

        headers = headers or {}
        params = params or {}

        error_msg = None

        #print(f"JSON DATA:\n\n{json_data}")

        for attempt in range(self.max_retries):
            response = None  # Track response for cleanup
            try:
                response = requests.request(
                    method=method,
                    url=url,
                    headers=headers,
                    params=params,
                    json=json_data,
                    timeout=self.timeout,
                    auth=authentication
                )
                self.last_request_time = time()

                response.raise_for_status()
                data = response.json()

                # Handle API-specific error messages
                if self._has_api_error(data):
                    logger.error(f"API Error: {self._extract_error_message(data)}")
                    return None, None

                if self._is_rate_limit_notice(data):
                    logger.warning("Rate limit notice detected")
                    self._handle_rate_limit()
                    continue

                return data, None

            except requests.exceptions.RequestException as e:
                logger.warning(
                    f"Request failed (attempt {attempt + 1}/{self.max_retries}): {str(e)}"
                )
                if attempt == self.max_retries - 1:
                    logger.error("Max retries reached. Giving up.")
                    return None, e
                error_msg = e
                sleep(2**attempt)  # Exponential backoff

            except Exception as err:
                print(f"=> API call error: {err}")
                error_msg = err

            finally:
                # Ensure response is closed to prevent socket leak
                if response is not None:
                    response.close()

        return None, error_msg

    async def _make_request_async(
        self,
        method: str,
        url: str,
        headers: Optional[Dict] = None,
        params: Optional[Dict] = None,
        json_data: Optional[Dict] = None,
        auth: Optional[HTTPBasicAuth] = None,
    ) -> Tuple[Optional[Dict[str, Any]], Optional[Exception]]:
        """
        Async version of _make_request using aiohttp.

        Use this in async context to avoid blocking the event loop.
        Essential for maintaining SSE heartbeats and preventing 504 timeouts.

        Args:
            method: HTTP method ('GET', 'POST', etc.')
            url: Endpoint URL
            headers: Request headers
            params: Query parameters
            json_data: Request body for POST/PUT requests
            auth: HTTPBasicAuth object for authentication (converted to Authorization header)

        Returns:
            Tuple of (data, error) where data is parsed JSON or None
        """
        from api.async_http import AsyncHTTPClient
        import base64

        # Convert HTTPBasicAuth to Authorization header for aiohttp
        if auth:
            credentials = f"{auth.username}:{auth.password}"
            encoded = base64.b64encode(credentials.encode()).decode()
            if not headers:
                headers = {}
            headers["Authorization"] = f"Basic {encoded}"

        for attempt in range(self.max_retries):
            try:
                # 🔥 Filter out None values from params (aiohttp rejects None)
                if params:
                    params = {k: v for k, v in params.items() if v is not None}

                data = await AsyncHTTPClient.request(
                    method=method,
                    url=url,
                    headers=headers,
                    params=params,
                    json=json_data,
                    timeout=self.timeout
                )

                if self._has_api_error(data):
                    logger.error(f"API Error: {self._extract_error_message(data)}")
                    return None, None

                return data, None

            except Exception as e:
                # ✅ FIX: Log more details about the error including URL and status code
                error_details = str(e)
                if hasattr(e, 'status'):
                    error_details = f"HTTP {e.status}: {e.message if hasattr(e, 'message') else str(e)}"
                logger.warning(
                    f"Async request failed (attempt {attempt + 1}/{self.max_retries}) to {url}: {error_details}"
                )
                if attempt == self.max_retries - 1:
                    return None, e
                await asyncio.sleep(2 ** attempt)  # Non-blocking backoff

        return None, Exception("Max retries exceeded")

    def _has_api_error(self, response_data: Dict) -> bool:
        """Check response for API-specific error messages."""
        return "Error Message" in response_data

    def _extract_error_message(self, response_data: Dict) -> str:
        """Extract error message from API response."""
        return response_data.get("Error Message", "Unknown error")

    def _is_rate_limit_notice(self, response_data: Dict) -> bool:
        """Check if response contains a rate limit notice."""
        return "Note" in response_data and "rate limit" in response_data["Note"].lower()
