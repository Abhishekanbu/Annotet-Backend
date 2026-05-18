## Project Structure

Here is an overview of the project's directory structure and the purpose of each key file and folder:

- **`.dockerignore`**: Specifies files and directories to exclude when building a Docker image. This helps to keep the image lightweight by not including development dependencies or temporary files.
- **`.gitignore`**: A list of files and directories that Git should ignore. This prevents files like `node_modules` or `.env` from being committed to the repository.
- **`bun.lock`**: The lockfile for the Bun package manager. It ensures that the exact same versions of dependencies are installed across different environments.
- **`DOCKERFILE`**: Contains the instructions for building the Docker image of the application.
- **`package.json`**: Defines the project's metadata, including its name, version, dependencies, and scripts for running tasks like starting the application or running tests.
- **`README.md`**: The file you are currently reading. It provides documentation for the project.
- **`tsconfig.json`**: The configuration file for the TypeScript compiler. It specifies how TypeScript files should be compiled into JavaScript.

### Directories

- **`src/`**: The main source code directory for the application.
  - **`data/`**: Contains static data files used by the application.
    - **`projectMapping.json`**: A JSON file for mapping project-related data.
  - **`mastra/`**: This directory holds the core logic for the Mastra MCP client.
    - **`FastMCPClient.ts`**: An optimized or "fast" implementation of the MCP client.
    - **`helpers.ts`**: A collection of helper functions used across the application.
    - **`index.ts`**: The main entry point for the Mastra MCP client module.
    - **`MastraMCPClient.ts`**: The primary implementation of the Mastra MCP client.
    - **`schema.ts`**: Defines data schemas and types used within the application.
    - **`setup.ts`**: Contains setup and configuration scripts for the application (eg API Key setup, Milvus Setup, PG DB setup, Including table creation).
    - **`agents/`**: This sub-directory contains logic related to agents.
      - **`agents.ts`**: Defines the behavior and capabilities of agents.
    - **`api/`**: This sub-directory handles API-related functionality.
      - **`agentsApi.ts`**: API endpoints related to agents.
      - **`apiSchema.ts`**: Defines the schemas for API requests and responses.
      - **`handler_reports.ts`**: Request handlers specifically for generating or processing reports.
      - **`handler.ts`**: General-purpose request handlers for the API.
      - **`REPORTS.md`**: Documentation related to the reports API.
      - **`reportsApi.ts`**: API endpoints for managing reports.
    - **`databases/`**: This sub-directory contains the client implementations for different databases.
      - **`MilvusClient.ts`**: A client for interacting with a Milvus database.
      - **`PostgresClient.ts`**: A client for interacting with a PostgreSQL database.
      - **`PostgresSessionClient.ts`**: A client for managing user sessions in PostgreSQL.
      - **`PostgresUserRoleClient.ts`**: A client for managing user roles in PostgreSQL.
    - **`workflow/`**: This sub-directory contains the logic for defining and executing workflows.
      - **`prompts.ts`**: Contains prompts used in various workflows.
      - **`steps.ts`**: Defines the individual steps that make up a workflow.
      - **`workflow.ts`**: The core logic for orchestrating workflows.

## Key Components

This section provides a more detailed explanation of the most important components of the application and how they interact with each other.

- **`MastraMCPClient.ts`**: This is the main client for interacting with the Demo MCP server. It is responsible for sending requests to the server and handling the responses. It uses the other components, such as the database clients and the workflow engine, to fulfill the requests.

- **Database Clients**: The application uses several database clients to interact with different databases.
  - **`MilvusClient.ts`**: This client is used to interact with a Milvus database. Milvus is a vector database that is used for similarity search and other machine learning tasks.
  - **`PostgresClient.ts`**: This client is used to interact with a PostgreSQL database. PostgreSQL is a powerful open-source relational database.
  - **`PostgresSessionClient.ts`**: This client is used to manage user sessions in the PostgreSQL database. It is responsible for creating, reading, updating, and deleting sessions.
  - **`PostgresUserRoleClient.ts`**: This client is used to manage user roles in the PostgreSQL database. It is responsible for creating, reading, updating, and deleting user roles.

- **Workflow Engine**: The workflow engine is responsible for executing workflows. A workflow is a series of steps that are executed in a specific order. The workflow engine uses the other components, such as the database clients and the MCP clients, to execute the steps in the workflow.

### Component Interaction

The `MastraMCPClient` is the central component of the application. It receives requests from the user and then uses the other components to fulfill the requests. For example, if a user wants to create a new user, the `MastraMCPClient` will use the `PostgresUserRoleClient` to create the user in the PostgreSQL database. If a user wants to perform a similarity search, the `MastraMCPClient` will use the `MilvusClient` to perform the search in the Milvus database.

The workflow engine is used to automate complex tasks. For example, a workflow could be created to automatically create a new user, assign a role to the user, and then send a welcome email to the user. The workflow engine would use the `PostgresUserRoleClient` and an email client to perform these tasks.


### Submitting Pull Requests

If you would like to submit a pull request, please follow these steps:

1. Fork the repository and create a new branch for your changes.
2. Make your changes in your branch.
3. Write unit tests for your changes.
4. Make sure that all the tests pass.
5. Submit a pull request to the develop branch of the repository.

In your pull request, please include a clear and concise description of the changes that you have made.

#### Orchestration Flow
<img src="orchestration.png" alt="Alt text" width="500" height="300">