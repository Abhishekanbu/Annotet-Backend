from pydantic_settings import BaseSettings, SettingsConfigDict
from pydantic import SecretStr, BaseModel

class AppSettings(BaseSettings):
    mcp_server_client_key: SecretStr
    weather_api: SecretStr
    datadog_api: SecretStr
    datadog_app: SecretStr
    sonarqube_api: SecretStr
    sonarqube_sfcc_api: SecretStr

    jira_api: SecretStr
    jira_user: SecretStr
    snyk_token: SecretStr
    snyk_org: SecretStr
    snow_username: str
    snow_password: SecretStr
    #test
        # OAuth2 configuration
    snow_oauth_token_url: str | None = None
    snow_client_id: str | None = None
    snow_client_secret: SecretStr | None = None
    snow_oauth_scope: str | None = None

    # Optional: provide a pre-issued token directly
    snow_access_token: SecretStr | None = None

    # ✅ Add these two new fields for Statuspage
    statuspage_api_key: SecretStr
    statuspage_page_id: str
    site24x7_client_id: str
    site24x7_client_secret: SecretStr
    site24x7_refresh_token: SecretStr
    site24x7_oauth_token_url: str = "https://accounts.zoho.com/oauth/v2/token"
    site24x7_token: SecretStr | None = None  # <-- Add this for current access token use

     # ✅ Opsgenie Configuration
    opsgenie_api_key: SecretStr | None = None
    opsgenie_base_url: str = "https://api.opsgenie.com/v2"

    # ✅ Cisco Umbrella Configuration
    umbrella_api_key: str | None = None
    umbrella_key_secret: SecretStr | None = None
    umbrella_org_id: str = "2557962"
    umbrella_token_url: str = "https://api.umbrella.com/auth/v2/token"

    # ============================================================================
    # LLM Provider Configuration (for Datadog SQL Agent)
    # ============================================================================

    # LLM Provider Selection
    llm_provider: str = "gemini"  # Options: openai, gemini (default: gemini)
    llm_model: str | None = None  # Optional model override

    # OpenAI Configuration
    openai_api_key: SecretStr | None = None

    # Gemini/Vertex AI Configuration (DEFAULT PROVIDER)
    gemini_api_key: SecretStr | None = None
    gemini_client_email: str | None = None
    gemini_project_id: str | None = None
    gemini_location: str = "us-central1"

    # PG Database
    pg_host: str
    pg_port: int = 5432
    pg_user: str
    pg_password: SecretStr
    pg_database: str