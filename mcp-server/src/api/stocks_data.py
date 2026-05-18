import logging
from time import sleep, time
from typing import Any, Dict, Optional
from urllib.parse import urlencode

import requests

from api.schema import NewsSentimentItemOutput

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


class AlphaVantageClient:
    """
    A robust client for interacting with the Alpha Vantage API.

    Features:
    - Rate limiting handling
    - Proper error handling
    - Request retries
    - Configurable timeout
    - Safe API key handling
    """

    BASE_URL = "https://www.alphavantage.co/query"
    RATE_LIMIT_DELAY = 60  # seconds (free tier has 5 requests/minute)

    def __init__(self, api_key: str, timeout: int = 10, max_retries: int = 3):
        """
        Initialize the Alpha Vantage client.

        Args:
            api_key: Your Alpha Vantage API key
            timeout: Request timeout in seconds
            max_retries: Maximum number of retries for failed requests
        """
        if not api_key:
            logger.error("Need API Key")

        self.api_key = api_key
        self.timeout = timeout
        self.max_retries = max_retries
        self.last_request_time = 0

    def _handle_rate_limit(self):
        """Ensure we respect Alpha Vantage's rate limits."""
        elapsed = time() - self.last_request_time
        if elapsed < self.RATE_LIMIT_DELAY:
            sleep_time = self.RATE_LIMIT_DELAY - elapsed
            logger.info(f"Rate limit reached. Sleeping for {sleep_time:.1f} seconds")
            sleep(sleep_time)

    def _make_request(self, params: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """
        Make a request to the Alpha Vantage API with proper error handling.

        Args:
            params: Dictionary of query parameters

        Returns:
            JSON response as dict or None if request fails
        """
        self._handle_rate_limit()

        # Add API key to params
        params["apikey"] = self.api_key

        for attempt in range(self.max_retries):
            try:
                response = requests.get(
                    self.BASE_URL, params=params, timeout=self.timeout
                )
                self.last_request_time = time()

                response.raise_for_status()  # Raises HTTPError for bad responses

                data = response.json()

                # Check for Alpha Vantage error messages in response
                if "Error Message" in data:
                    error_msg = data["Error Message"]
                    logger.error(f"API Error: {error_msg}")
                    return None

                if "Note" in data and "rate limit" in data["Note"].lower():
                    logger.warning("Rate limit note detected")
                    self._handle_rate_limit()
                    continue

                return data

            except requests.exceptions.RequestException as e:
                logger.warning(
                    f"Request failed (attempt {attempt + 1}/{self.max_retries}): {str(e)}"
                )
                if attempt == self.max_retries - 1:
                    logger.error("Max retries reached. Giving up.")
                    return None
                sleep(2**attempt)  # Exponential backoff

        return None

    async def get_news_sentiment(self, tickers: str) -> Optional[Dict[str, Any]]:
        """
        Get news sentiment data for given tickers.

        Args:
            tickers: Comma-separated list of tickers (e.g., "AAPL,MSFT")
            topics: Optional comma-separated list of topics to filter on

        Returns:
            JSON response from API or None if request fails
        """
        params = {
            "function": "NEWS_SENTIMENT",
            "tickers": tickers,
        }

        logger.info(f"Fetching news sentiment for tickers: {tickers}")
        api_resp = self._make_request(params)
        api_resp = api_resp["feed"][0]

        return NewsSentimentItemOutput(
            title=api_resp["title"],
            url=api_resp["url"],
            time_published=api_resp["time_published"],
            authors=api_resp["authors"],
            summary=api_resp["summary"],
            source=api_resp["source"],
            category_within_source=api_resp["category_within_source"],
            source_domain=api_resp["source_domain"],
            topics=api_resp["topics"],
            overall_sentiment_score=api_resp["overall_sentiment_score"],
            overall_sentiment_label=api_resp["overall_sentiment_label"],
            ticker_sentiment=api_resp["ticker_sentiment"],
        )
