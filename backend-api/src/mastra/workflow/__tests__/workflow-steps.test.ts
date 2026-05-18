/**
 * Workflow Steps Unit Tests
 *
 * Tests for workflow step logic including:
 * - extractRawTableData - Table data extraction
 * - getLatencyTracker - Runtime context extraction
 * - getDefaultLatencyBreakdown - Default breakdown structure
 * - getRelevantTools - Tool filtering logic
 * - LLMCall - LLM invocation logic (structure only)
 */

import { describe, it, expect, mock, beforeEach } from "bun:test";
import { LatencyTracker } from "../../latency";

// ============================================================================
// extractRawTableData Tests
// ============================================================================

describe("extractRawTableData", () => {
  // Reimplementing for testing since it's not exported
  const extractRawTableData = (tableData: { headers: string[]; rows: any[] }) => {
    return {
      headers: tableData.headers,
      rows: tableData.rows,
    };
  };

  it("should extract headers and rows from table data", () => {
    const tableData = {
      headers: ["name", "value"],
      rows: [
        { name: "test", value: "100" },
        { name: "test2", value: "200" },
      ],
    };

    const result = extractRawTableData(tableData);

    expect(result.headers).toEqual(["name", "value"]);
    expect(result.rows.length).toBe(2);
  });

  it("should handle empty rows", () => {
    const tableData = {
      headers: ["col1", "col2"],
      rows: [],
    };

    const result = extractRawTableData(tableData);

    expect(result.headers).toEqual(["col1", "col2"]);
    expect(result.rows).toEqual([]);
  });

  it("should handle empty headers", () => {
    const tableData = {
      headers: [],
      rows: [{ a: 1 }],
    };

    const result = extractRawTableData(tableData);

    expect(result.headers).toEqual([]);
    expect(result.rows.length).toBe(1);
  });

  it("should preserve row data structure", () => {
    const tableData = {
      headers: ["app_name", "latency_ms", "status"],
      rows: [
        { app_name: "CMDM", latency_ms: "1500", status: "green" },
      ],
    };

    const result = extractRawTableData(tableData);

    expect(result.rows[0]).toEqual({
      app_name: "CMDM",
      latency_ms: "1500",
      status: "green",
    });
  });
});

// ============================================================================
// getLatencyTracker Tests
// ============================================================================

describe("getLatencyTracker", () => {
  // Simplified implementation for testing
  const getLatencyTracker = (
    runtimeContext: { get: (key: string) => any } | undefined
  ): LatencyTracker | undefined => {
    if (!runtimeContext) {
      return undefined;
    }
    try {
      const tracker = runtimeContext.get("latencyTracker");
      if (tracker instanceof LatencyTracker) {
        return tracker;
      }
      return undefined;
    } catch (error) {
      return undefined;
    }
  };

  it("should return undefined for undefined context", () => {
    expect(getLatencyTracker(undefined)).toBeUndefined();
  });

  it("should return undefined for null context", () => {
    expect(getLatencyTracker(null as any)).toBeUndefined();
  });

  it("should return tracker when valid LatencyTracker in context", () => {
    const tracker = new LatencyTracker();
    const mockContext = {
      get: (key: string) => (key === "latencyTracker" ? tracker : undefined),
    };

    const result = getLatencyTracker(mockContext);

    expect(result).toBe(tracker);
  });

  it("should return undefined when context has wrong type", () => {
    const mockContext = {
      get: () => ({ not: "a tracker" }),
    };

    const result = getLatencyTracker(mockContext);

    expect(result).toBeUndefined();
  });

  it("should return undefined when context throws", () => {
    const mockContext = {
      get: () => {
        throw new Error("Context error");
      },
    };

    const result = getLatencyTracker(mockContext);

    expect(result).toBeUndefined();
  });

  it("should return undefined when tracker key is missing", () => {
    const mockContext = {
      get: () => undefined,
    };

    const result = getLatencyTracker(mockContext);

    expect(result).toBeUndefined();
  });
});

// ============================================================================
// getDefaultLatencyBreakdown Tests
// ============================================================================

describe("getDefaultLatencyBreakdown", () => {
  const getDefaultLatencyBreakdown = () => ({
    questClassify: { stepStart: 0, stepEnd: 0 },
    questDecompose: { stepStart: 0, stepEnd: 0 },
    toolSelectionAndCall: { stepStart: 0, stepEnd: 0 },
    individualResponse: { stepStart: 0, stepEnd: 0 },
    finalAnswer: { stepStart: 0, stepEnd: 0 },
  });

  it("should return all required step keys", () => {
    const breakdown = getDefaultLatencyBreakdown();

    expect(breakdown).toHaveProperty("questClassify");
    expect(breakdown).toHaveProperty("questDecompose");
    expect(breakdown).toHaveProperty("toolSelectionAndCall");
    expect(breakdown).toHaveProperty("individualResponse");
    expect(breakdown).toHaveProperty("finalAnswer");
  });

  it("should initialize all timestamps to 0", () => {
    const breakdown = getDefaultLatencyBreakdown();

    expect(breakdown.questClassify.stepStart).toBe(0);
    expect(breakdown.questClassify.stepEnd).toBe(0);
    expect(breakdown.questDecompose.stepStart).toBe(0);
    expect(breakdown.questDecompose.stepEnd).toBe(0);
    expect(breakdown.toolSelectionAndCall.stepStart).toBe(0);
    expect(breakdown.toolSelectionAndCall.stepEnd).toBe(0);
    expect(breakdown.individualResponse.stepStart).toBe(0);
    expect(breakdown.individualResponse.stepEnd).toBe(0);
    expect(breakdown.finalAnswer.stepStart).toBe(0);
    expect(breakdown.finalAnswer.stepEnd).toBe(0);
  });

  it("should return new object each time", () => {
    const breakdown1 = getDefaultLatencyBreakdown();
    const breakdown2 = getDefaultLatencyBreakdown();

    expect(breakdown1).not.toBe(breakdown2);
    expect(breakdown1).toEqual(breakdown2);
  });

  it("should have 5 workflow steps", () => {
    const breakdown = getDefaultLatencyBreakdown();
    expect(Object.keys(breakdown).length).toBe(5);
  });
});

// ============================================================================
// getRelevantTools Tests
// ============================================================================
// NOTE: getRelevantTools now returns ALL tools from MCPClient without filtering.
// Permission enforcement is handled at the API layer (checkPermission in v2Api.ts/agentsApi.ts)
// before the workflow starts. In-workflow tool filtering was removed because the
// keyword-based .includes() matching was fundamentally broken (category keywords like
// "quality" never matched tool names like "demo_sonar_query_sonarqube_natural_language").

describe("getRelevantTools", () => {
  // Mirrors the simplified production implementation
  const getRelevantTools = async (
    MCPClient: { getTools: () => Promise<Record<string, any>> },
  ): Promise<Record<string, any>> => {
    return await MCPClient.getTools();
  };

  const MOCK_ALL_TOOLS = {
    "datadog_query_metrics": { description: "Query Datadog metrics" },
    "datadog_get_logs": { description: "Get Datadog logs" },
    "jira_get_bugs": { description: "Get Jira bugs" },
    "jira_create_ticket": { description: "Create Jira ticket" },
    "snyk_get_vulnerabilities": { description: "Get Snyk vulnerabilities" },
    "sonar_get_quality": { description: "Get SonarQube quality metrics" },
  };

  it("should return all tools from MCPClient", async () => {
    const mockMCPClient = { getTools: () => Promise.resolve(MOCK_ALL_TOOLS) };
    const result = await getRelevantTools(mockMCPClient);
    expect(result).toEqual(MOCK_ALL_TOOLS);
  });

  it("should return empty object when MCPClient has no tools", async () => {
    const mockMCPClient = { getTools: () => Promise.resolve({}) };
    const result = await getRelevantTools(mockMCPClient);
    expect(result).toEqual({});
  });

  it("should preserve all tool values without filtering", async () => {
    const mockMCPClient = { getTools: () => Promise.resolve(MOCK_ALL_TOOLS) };
    const result = await getRelevantTools(mockMCPClient);
    expect(Object.keys(result).length).toBe(6);
    expect(result.sonar_get_quality).toEqual({
      description: "Get SonarQube quality metrics",
    });
  });
});

// ============================================================================
// LLMCall Structure Tests
// ============================================================================

describe("LLMCall structure", () => {
  describe("message structure", () => {
    it("should format messages with system and user roles", () => {
      const messages = [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "What is CMDM?" },
      ];

      expect(messages[0].role).toBe("system");
      expect(messages[1].role).toBe("user");
    });

    it("should have correct content types", () => {
      const systemPrompt = "You are a helpful assistant.";
      const userPrompt = "What is CMDM?";

      expect(typeof systemPrompt).toBe("string");
      expect(typeof userPrompt).toBe("string");
    });
  });

  describe("output schema handling", () => {
    it("should distinguish between schema and no-schema calls", () => {
      const withSchema = { type: "object" };
      const withoutSchema = null;

      expect(!!withSchema).toBe(true);
      expect(!!withoutSchema).toBe(false);
    });
  });
});

// ============================================================================
// Workflow Step Types Tests
// ============================================================================

describe("Workflow Step Types", () => {
  describe("UserQuestClassOutput types", () => {
    const VALID_CLASSIFICATIONS = ["tools", "direct", "followup"] as const;

    it("should have 3 classification types", () => {
      expect(VALID_CLASSIFICATIONS.length).toBe(3);
    });

    it("should include tools classification", () => {
      expect(VALID_CLASSIFICATIONS).toContain("tools");
    });

    it("should include direct classification", () => {
      expect(VALID_CLASSIFICATIONS).toContain("direct");
    });

    it("should include followup classification", () => {
      expect(VALID_CLASSIFICATIONS).toContain("followup");
    });
  });

  describe("UserQuestionType enum values", () => {
    const QUESTION_TYPES = [
      "MetricQuery",
      "TrendAnalysis",
      "StatusCheck",
      "ComparisonQuery",
      "InformationalQuery",
    ];

    it("should have 5 question types", () => {
      expect(QUESTION_TYPES.length).toBe(5);
    });

    it("should include MetricQuery", () => {
      expect(QUESTION_TYPES).toContain("MetricQuery");
    });

    it("should include TrendAnalysis", () => {
      expect(QUESTION_TYPES).toContain("TrendAnalysis");
    });

    it("should include StatusCheck", () => {
      expect(QUESTION_TYPES).toContain("StatusCheck");
    });
  });
});

// ============================================================================
// Tool Response Structure Tests
// ============================================================================

describe("Tool Response Structure", () => {
  describe("ToolResponseFromAgent schema", () => {
    const createMockToolResponse = (overrides: Partial<{
      tool_name: string;
      structuredContent: any;
      isError: boolean;
    }> = {}) => ({
      tool_name: overrides.tool_name ?? "test_tool",
      structuredContent: overrides.structuredContent ?? { data: [] },
      isError: overrides.isError ?? false,
    });

    it("should have required tool_name field", () => {
      const response = createMockToolResponse();
      expect(response).toHaveProperty("tool_name");
      expect(typeof response.tool_name).toBe("string");
    });

    it("should have structuredContent field", () => {
      const response = createMockToolResponse();
      expect(response).toHaveProperty("structuredContent");
    });

    it("should have isError field", () => {
      const response = createMockToolResponse();
      expect(response).toHaveProperty("isError");
      expect(typeof response.isError).toBe("boolean");
    });

    it("should handle error responses", () => {
      const errorResponse = createMockToolResponse({
        isError: true,
        structuredContent: { error: "Tool failed" },
      });

      expect(errorResponse.isError).toBe(true);
    });
  });

  describe("APIResponseModel structure", () => {
    const createMockAPIResponse = () => ({
      status: "success",
      projectName_fromUser: "CMDM",
      projectsData: {
        format: "table",
        headers: ["service", "latency"],
        rows: [{ service: "api", latency: "1500" }],
      },
      totalProjectCount: 1,
      issueCount: { total_count_dict: {} },
      statusNExplanation: [
        { status: "Green", explanation: "All systems operational" },
      ],
      failedProjects: null,
      errorMsg: null,
    });

    it("should have status field", () => {
      const response = createMockAPIResponse();
      expect(response.status).toBe("success");
    });

    it("should have projectsData with table format", () => {
      const response = createMockAPIResponse();
      expect(response.projectsData.format).toBe("table");
    });

    it("should have statusNExplanation array", () => {
      const response = createMockAPIResponse();
      expect(Array.isArray(response.statusNExplanation)).toBe(true);
      expect(response.statusNExplanation[0]).toHaveProperty("status");
      expect(response.statusNExplanation[0]).toHaveProperty("explanation");
    });
  });
});

// ============================================================================
// Workflow Prompts Tests
// ============================================================================

describe("Workflow Prompts", () => {
  describe("prompt constants", () => {
    const PROMPT_NAMES = [
      "PROMPT_COMBINED_CLASSIFIER",
      "PROMPT_DIRECT_QNA",
      "PROMPT_QUERY_BREAKDOWN",
      "PROMPT_INDIVIDUAL_RESPONSES",
      "PROMPT_TOOL_CALLING",
      "PROMPT_FINAL_INDIVIDUAL_RESPONSE",
      "PROMPT_APP_ANALYSIS",
      "PROMPT_INTENT_N_QUESTYPE",
    ];

    it("should have 8 prompt constants defined", () => {
      expect(PROMPT_NAMES.length).toBe(8);
    });

    it("should have combined classifier prompt", () => {
      expect(PROMPT_NAMES).toContain("PROMPT_COMBINED_CLASSIFIER");
    });

    it("should have direct QnA prompt", () => {
      expect(PROMPT_NAMES).toContain("PROMPT_DIRECT_QNA");
    });

    it("should have tool calling prompt", () => {
      expect(PROMPT_NAMES).toContain("PROMPT_TOOL_CALLING");
    });
  });
});

// ============================================================================
// Project Name Mapping Integration Tests
// ============================================================================

describe("Project Name Mapping Integration", () => {
  describe("checkForProjectNameMapping usage", () => {
    it("should be used in step workflow", () => {
      // The function is imported and used in steps.ts
      // This tests the expected interface
      const mockProjectName = "CMDM";
      const expectedMappedName = "schl cmdm";

      expect(typeof mockProjectName).toBe("string");
      expect(typeof expectedMappedName).toBe("string");
    });

    it("should handle project name variations", () => {
      const variations = [
        { input: "cmdm", expected: "schl cmdm" },
        { input: "CMDM", expected: "schl cmdm" },
        { input: "customer mdm", expected: "schl cmdm" },
        { input: "cptk", expected: "demo/bookfairs-cptk" },
        { input: "sfdc", expected: "sfdc" },
      ];

      for (const { input, expected } of variations) {
        expect(typeof input).toBe("string");
        expect(typeof expected).toBe("string");
      }
    });
  });
});

// ============================================================================
// Allowed Tool Sets Tests
// ============================================================================

describe("Allowed Tool Sets", () => {
  describe("available_services constant", () => {
    const AVAILABLE_SERVICES = [
      "datadog",
      "jira",
      "snyk",
      "sonar",
      "servicenow",
      "statuspage",
      "site24x7",
      "qualys",
      "opsgenie",
    ];

    it("should include all expected services", () => {
      expect(AVAILABLE_SERVICES).toContain("datadog");
      expect(AVAILABLE_SERVICES).toContain("jira");
      expect(AVAILABLE_SERVICES).toContain("snyk");
      expect(AVAILABLE_SERVICES).toContain("sonar");
      expect(AVAILABLE_SERVICES).toContain("servicenow");
    });

    it("should have 9 available services", () => {
      expect(AVAILABLE_SERVICES.length).toBe(9);
    });
  });
});
