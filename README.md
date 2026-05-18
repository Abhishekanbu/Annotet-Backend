# Annotet Security Platform - Backend

Backend services for the Annotet Security Agentic Platform, including MCP servers and API.

## Structure

```
.
├── mcp-server/          # Python MCP servers for data integration
└── backend-api/         # Node.js/TypeScript API with Mastra orchestration
```

## Quick Start

### 1. MCP Server

```bash
cd mcp-server
cp .env.example .env  # Add your database credentials
docker build -t demo-mcp-server:v1 -f ./DOCKERFILE .
docker run -d -p 8000:8000 --name mcp-server demo-mcp-server:v1
```

### 2. Backend API

```bash
cd backend-api
cp .env.example .env  # Add your API keys and credentials
docker-compose up -d
```

## Environment Variables

See `.env.example` files in each directory for required configuration.

## Integrated Data Sources

- Dynatrace, DataDog, Silverfort, ITAM, Jira Tickets
- SonarQube, Snyk, Qualys, Umbrella, SentinelOne

## Documentation

- [System Design](SYSTEM_DESIGN_DOCUMENT.md)
- [MCP Architecture](MCP_SYSTEM_DESIGN.md)
- [Adding New Sources](ADDING_NEW_TABLES_GUIDE.md)
