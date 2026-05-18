FROM python:3.11-slim

WORKDIR /app

# Install curl for healthcheck
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*

# Install dependencies
COPY scheduler/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy scheduler code
COPY scheduler/ ./scheduler/

# Copy project mapping (shared with client)
COPY src/data/projectMapping.json ./data/projectMapping.json

EXPOSE 8080

CMD ["uvicorn", "scheduler.main:app", "--host", "0.0.0.0", "--port", "8080"]
