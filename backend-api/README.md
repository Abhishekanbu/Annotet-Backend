# Demo MCP Client - TypeScript

## Introduction

MCP Client designed to interact with Demo MCP Server: https://github.com/sanjayatadapixer/annotetsec-agentic-mcp-servers-repo

## How to Run

**Pre Requisites**
Ensure docker is installed on your machine: https://docs.docker.com/

1. **Get the git Repo**
	- Get the git repo on your local machine. In the terminal, in your desired directory type: `git clone https://github.com/pixerlens/annotetsec-mcp-client-performance-repo-.git`
	- Navigate to the directory of this project
	- Start Docker desktop app

2. **Prepare Environment Variables**
	- Make sure you have a `.env` file in the `root` directory (outside the `src` directory)
	- This file should contain all required API keys and configuration values. Required key names:
	  ```env
        OPENAI_API_KEY=
		MCP_SERVER_URL=http://10.153.13.185:8000/mcp
		LF_SECRET_KEY=
		LF_PUBLIC_KEY=
		LANGFUSE_BASE_URL=https://us.cloud.langfuse.com
		PROJECT_NAME_MAPPING_PATH=/usr/src/data/projectMapping.json
	  # ...add other keys as needed
	  ```
3. **Update Server Address If Avaialble**
    - If you have the server running on an address then update the server address in the `.env` file
    - If no server address is avaialble at the moment then use http://localhost:8000/mcp

4. **Build the Docker Image**
	- Open terminal in the project forlder and type the following instructions:
	```sh
	docker build -t demo-mcp-client:v1 -f ./DOCKERFILE .
	```
5. **Run the Docker Container**
	In the same terminal:
	```sh
	docker run -p 4000:4000 demo-mcp-client:v1
	```

The client will be available at `http://localhost:4000`.

## How to Test

You can confirm that the client is running at `http://localhost:4000/docs` in your browser, or use the BASE URL configured

Please refer to the `docs` folder for more details
---