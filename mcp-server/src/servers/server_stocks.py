"""
Run from the repository root:
    uv run examples/snippets/servers/oauth_server.py
"""

import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))
import asyncio
from typing import Any

from dotenv import load_dotenv
from mcp.server.auth.provider import AccessToken, TokenVerifier
from mcp.server.auth.settings import AuthSettings
from mcp.server.fastmcp import FastMCP
from pydantic import AnyHttpUrl
from api.schema import NewsSentimentData, NewsSentimentItemOutput

from src.api.stocks_data import AlphaVantageClient

# Load the .env file
env_path = "./src/.env.local"
load_dotenv(dotenv_path=env_path)


class SimpleTokenVerifier(TokenVerifier):
    """Simple token verifier for demonstration."""

    async def verify_token(self, token: str) -> AccessToken | None:
        pass  # This is where you would implement actual token validation


# Create FastMCP instance as a Resource Server
mcp = FastMCP("Stocks Data", port=8000)  ## port parameter here


@mcp.tool()
async def get_news_sentiment_for_ticker(data: NewsSentimentData) -> Any:
    """Get news sentiment for a specific ticker or stock symbol"""
    client = AlphaVantageClient(api_key=os.getenv("ALPHA_VINTAGE_API"))

    resp = await client.get_news_sentiment(tickers=data.ticker_name)

    print(resp)

    return resp


if __name__ == "__main__":
    mcp.run(transport="streamable-http")

