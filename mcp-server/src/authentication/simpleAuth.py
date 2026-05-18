import secrets  # <-- Add this import
from typing import Any
from pydantic import AnyHttpUrl, Field
#from __future__ import annotations
from typing import Any, cast
from fastmcp.server.auth.auth import TokenVerifier, AccessToken
import logging
logger = logging.getLogger(__name__)

class SimpleAPIKeyVerifier(TokenVerifier):
    """
    A simple TokenVerifier that validates a static API key.

    This class checks if the provided bearer token exactly matches a
    pre-configured "stored" API key.
    """

    def __init__(
        self,
        api_key: str,
        base_url: AnyHttpUrl | str | None = None,
        required_scopes: list[str] | None = None,
    ):
        """
        Initialize the API key verifier.

        Args:
            api_key: The secret API key to check against.
            base_url: The base URL of this server.
            required_scopes: Scopes that are required for all requests (optional).
        """
        super().__init__(resource_server_url=base_url, required_scopes=required_scopes)
        if not api_key:
            # Ensure the API key is not empty
            raise ValueError("api_key cannot be empty")
        
        self.api_key = api_key
        logger.info("SimpleAPIKeyVerifier initialized.")

    async def verify_token(self, token: str) -> AccessToken | None:
        """
        Verify a bearer token against the stored API key.

        This uses a constant-time comparison to prevent timing attacks.

        Args:
            token: The incoming bearer token (API key) from the client.

        Returns:
            AccessToken object if the token is valid (access granted),
            None otherwise (access denied).
        """
        
        if not token:
            return None  # No token provided, deny access

        try:
            # **IMPORTANT**: Use secrets.compare_digest for secure,
            # constant-time comparison to protect against timing attacks.
            # Do NOT use a simple '==' comparison (e.g., self.api_key == token).
            
            if secrets.compare_digest(self.api_key, token):
            #if self.api_key == token:
           
                # --- ACCESS GRANTED ---
                # The token matches the stored API key.
                logger.debug("API key verification successful.")
                
                # We return a default AccessToken.
                # If your application needs user info or scopes,
                # you could add them to the claims dictionary here.
                # Example:
                # return AccessToken(claims={"sub": "api_key_user", "scope": "read write"})
                return AccessToken(
                    token=token,
                    client_id="mcp_client_mastra",
                    scopes=["read", "write"]
                )

        except TypeError:
            # This handles cases where the token is not a string
            logger.warning("Invalid token type received for comparison.")
            return None # Deny access

        # --- ACCESS DENIED ---
        # secrets.compare_digest returned False; the token does not match.
        logger.warning("API key verification failed.")
        return None