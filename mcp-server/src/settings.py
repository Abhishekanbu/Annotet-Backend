import os
import sys
from pathlib import Path

# ============================================================================
# CRITICAL: sys.path Configuration with Defensive Fallbacks
# ============================================================================
# This MUST be the first code that executes in settings.py
# Multiple strategies ensure imports work in all environments (Docker, local, etc.)
# ============================================================================

def _configure_sys_path_with_fallbacks():
    """
    Configure sys.path with multiple fallback strategies.

    Strategy 1 (PRIMARY): Use __file__ location (works in Docker + local)
    Strategy 2 (FALLBACK): Use os.getcwd() with assumptions
    Strategy 3 (EMERGENCY): Add common Docker paths

    Returns:
        tuple: (src_dir, project_root) paths that were added
    """
    paths_added = []

    # Strategy 1 (PRIMARY): Use __file__ - most reliable
    try:
        src_dir = str(Path(__file__).resolve().parent)  # /app/src in Docker
        project_root = str(Path(__file__).resolve().parent.parent)  # /app in Docker

        if src_dir not in sys.path:
            sys.path.insert(0, src_dir)
            paths_added.append(('primary', 'src_dir', src_dir))

        if project_root not in sys.path:
            sys.path.insert(0, project_root)
            paths_added.append(('primary', 'project_root', project_root))

        return src_dir, project_root

    except Exception as e:
        print(f"WARNING: Strategy 1 (__file__) failed: {e}")

    # Strategy 2 (FALLBACK): Use os.getcwd() with assumptions
    try:
        cwd = os.getcwd()
        # Assume we're in /app/src or similar
        if cwd.endswith('src') or cwd.endswith('src/'):
            src_dir = cwd
            project_root = str(Path(cwd).parent)
        else:
            # Assume we're in project root, src is a subdirectory
            project_root = cwd
            src_dir = os.path.join(cwd, 'src')

        if src_dir not in sys.path:
            sys.path.insert(0, src_dir)
            paths_added.append(('fallback', 'src_dir', src_dir))

        if project_root not in sys.path:
            sys.path.insert(0, project_root)
            paths_added.append(('fallback', 'project_root', project_root))

        print(f"WARNING:  Using fallback strategy with cwd={cwd}")
        return src_dir, project_root

    except Exception as e:
        print(f"WARNING:  Strategy 2 (cwd) failed: {e}")

    # Strategy 3 (EMERGENCY): Add common Docker paths
    try:
        emergency_paths = [
            '/app/src',          # Docker standard
            '/app',              # Docker project root
            '/code/src',         # Alternative Docker path
            '/code',             # Alternative Docker root
        ]

        for path in emergency_paths:
            if os.path.exists(path) and path not in sys.path:
                sys.path.insert(0, path)
                paths_added.append(('emergency', 'common_path', path))

        print(f"WARNING:  Using emergency fallback - added {len(paths_added)} paths")
        return emergency_paths[0] if emergency_paths else None, emergency_paths[1] if len(emergency_paths) > 1 else None

    except Exception as e:
        print(f"ERROR: All sys.path strategies failed: {e}")
        raise RuntimeError("Failed to configure sys.path - imports will fail") from e

# Execute sys.path configuration
src_dir, project_root = _configure_sys_path_with_fallbacks()

# Diagnostic: Print configured paths (helps debugging in Docker logs)
print(f"✅ sys.path configured: src_dir={src_dir}, project_root={project_root}")

from app_schemas import AppSettings
from configs.datadog_config import DEFAULT_LLM_PROVIDER, LLM_MODEL_DEFAULTS

import os
from dotenv import load_dotenv
env_path = "src/.env.local"#os.path.join(project_root, '.env.local')
load_dotenv(dotenv_path=env_path)

print(f"env path is: {env_path}")

# Get LLM provider from env (or use default from config)
llm_provider = os.getenv("LLM_PROVIDER", DEFAULT_LLM_PROVIDER)

# Get LLM model from env, or fall back to config default for the provider
llm_model = os.getenv("LLM_MODEL") or LLM_MODEL_DEFAULTS.get(llm_provider)

app_settings = AppSettings(
    mcp_server_client_key=os.getenv("MCP_SERVER_CLIENT_TOKEN"),
    weather_api=os.getenv("WEATHER_API"),
    datadog_api=os.getenv("DATADOG_API"),
    datadog_app=os.getenv("DATADOG_APP_KEY"),
    sonarqube_api=os.getenv("SONARQUBE_API_KEY"),
    sonarqube_sfcc_api=os.getenv("SONARQUBE_SFCC_API_KEY"),

    jira_api=os.getenv("JIRA_API_TOKEN"),
    jira_user=os.getenv("JIRA_USER"),
    snyk_token=os.getenv("SNYK_TOKEN"),
    snyk_org=os.getenv("SNYK_ORG_ID"),
    snow_username=os.getenv("SNOW_USERNAME", ""),
    snow_password=os.getenv("SNOW_PASSWORD", ""),
     # OAuth2
    snow_oauth_token_url=os.getenv("SNOW_OAUTH_TOKEN_URL", ""),
    snow_client_id=os.getenv("SNOW_CLIENT_ID", ""),
    snow_client_secret=os.getenv("SNOW_CLIENT_SECRET", ""),
    snow_oauth_scope=os.getenv("SNOW_OAUTH_SCOPE", ""),
    snow_access_token=os.getenv("SNOW_ACCESS_TOKEN", ""),
    pg_host=os.getenv("DB_HOST"),
    pg_port=int(os.getenv("DB_PORT", 5432)),
    pg_user=os.getenv("DB_USER"),
    pg_password=os.getenv("DB_PASSWORD"),
    pg_database=os.getenv("DB_NAME"),
    statuspage_api_key=os.getenv("STATUSPAGE_API_KEY"),
    statuspage_page_id=os.getenv("STATUSPAGE_PAGE_ID"),
    site24x7_token=os.getenv("SITE24X7_TOKEN"),  # optional short-lived access token
    site24x7_client_id=os.getenv("SITE24X7_CLIENT_ID"),
    site24x7_client_secret=os.getenv("SITE24X7_CLIENT_SECRET"),
    site24x7_refresh_token=os.getenv("SITE24X7_REFRESH_TOKEN"),
    site24x7_oauth_token_url=os.getenv("SITE24X7_OAUTH_TOKEN_URL"),
    opsgenie_api_key=os.getenv("OPSGENIE_API_KEY"),
    opsgenie_base_url=os.getenv("OPSGENIE_BASE_URL", "https://api.opsgenie.com/v2"),
    # Cisco Umbrella
    umbrella_api_key=os.getenv("UMBRELLA_API_KEY"),
    umbrella_key_secret=os.getenv("UMBRELLA_KEY_SECRET"),
    umbrella_org_id=os.getenv("UMBRELLA_ORG_ID", "2557962"),
    umbrella_token_url=os.getenv("UMBRELLA_TOKEN_URL", "https://api.umbrella.com/auth/v2/token"),
    # LLM Provider Configuration (for Datadog SQL Agent)
    # Uses defaults from configs/datadog_config.py if not set in .env
    llm_provider=llm_provider,  # Default: "gemini" from datadog_config
    llm_model=llm_model,  # Default: "gemini-2.5-pro" from datadog_config
    openai_api_key=os.getenv("OPENAI_API_KEY"),  # For SQL Agent LLM generation
    gemini_api_key=os.getenv("GEMINI_API_KEY"),  # Gemini/Vertex AI private key
    gemini_client_email=os.getenv("GEMINI_CLIENT_EMAIL"),  # Service account email
    gemini_project_id=os.getenv("GEMINI_PROJECT_ID"),  # Google Cloud project ID
    gemini_location=os.getenv("GEMINI_LOCATION", "us-central1"),  # Vertex AI location
)