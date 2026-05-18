/**
 * Schema Unit Tests
 *
 * Tests for Zod schema validation in the MCP Client.
 * Covers all schema definitions in schema.ts
 */

import { describe, it, expect } from "bun:test";
import {
  WorkflowInputSchema,
  UserQuestClassSchema,
  UserQuestClassOutputSchema,
  UserQuestionTypeEnum,
  UserQuestTypeClass,
  IntentAndQuestionTypeSchema,
  QueryAndIntentSchema,
  QueryAndIntentWithTypeSchema,
  UserSubqueryWithToolsSchema,
  IssuesCountNGroupSchema,
  StatusNExplanationSchema,
  APIResponseModelSchema,
  ServerResponseModelSchema,
  ToolResponseFromAgentSchema,
  ApplicationStatusResponseSchema,
  WorkflowResponseSchema,
  AllGraphStateSchema,
  TableDataSchema,
  ChartDataSchema,
  UserCacheSchema,
  LatencyBreakdownPerStepSchema,
  LatencyMetricsSchema,
} from "../schema";

// ============================================================================
// WORKFLOW INPUT SCHEMA TESTS
// ============================================================================

describe("WorkflowInputSchema", () => {
  it("should validate minimal valid input", () => {
    const input = {
      question: "What is the performance of CMDM?",
    };
    const result = WorkflowInputSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate full input with all fields", () => {
    const input = {
      question: "What is the performance of CMDM?",
      tools_dict: { tool1: "description1", tool2: "description2" },
      msgHist: [{ question: "Q1", answer: "A1", toolDataArray: null }],
    };
    const result = WorkflowInputSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with null tools_dict", () => {
    const input = {
      question: "Test question",
      tools_dict: null,
    };
    const result = WorkflowInputSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with null msgHist", () => {
    const input = {
      question: "Test question",
      msgHist: null,
    };
    const result = WorkflowInputSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing question", () => {
    const input = {
      tools_dict: { tool1: "description" },
    };
    const result = WorkflowInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject non-string question", () => {
    const input = {
      question: 123,
    };
    const result = WorkflowInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// USER QUESTION CLASSIFICATION SCHEMA TESTS
// ============================================================================

describe("UserQuestClassSchema", () => {
  it("should validate with 'direct' classification", () => {
    const input = {
      classification: "direct",
      applicationNames: null,
    };
    const result = UserQuestClassSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with 'tools' classification", () => {
    const input = {
      classification: "tools",
      applicationNames: ["CMDM", "CPTK"],
    };
    const result = UserQuestClassSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with 'followup' classification", () => {
    const input = {
      classification: "followup",
      applicationNames: [],
    };
    const result = UserQuestClassSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject invalid classification", () => {
    const input = {
      classification: "invalid",
      applicationNames: null,
    };
    const result = UserQuestClassSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should accept null applicationNames", () => {
    const input = {
      classification: "direct",
      applicationNames: null,
    };
    const result = UserQuestClassSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept array applicationNames", () => {
    const input = {
      classification: "tools",
      applicationNames: ["app1", "app2", "app3"],
    };
    const result = UserQuestClassSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

describe("UserQuestClassOutputSchema", () => {
  it("should validate complete output", () => {
    const input = {
      classification: "tools",
      applicationNames: ["CMDM"],
      question: "What is the performance of CMDM?",
      msgHist: null,
    };
    const result = UserQuestClassOutputSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with message history", () => {
    const input = {
      classification: "followup",
      applicationNames: null,
      question: "Tell me more",
      msgHist: [{ question: "Q1", answer: "A1", toolDataArray: null }],
    };
    const result = UserQuestClassOutputSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// USER QUESTION TYPE ENUM TESTS
// ============================================================================

describe("UserQuestionTypeEnum", () => {
  it("should reject removed 'direct' type", () => {
    const result = UserQuestionTypeEnum.safeParse("direct");
    expect(result.success).toBe(false);
  });

  it("should validate 'comparison' type", () => {
    const result = UserQuestionTypeEnum.safeParse("comparison");
    expect(result.success).toBe(true);
  });

  it("should validate 'detailed' type", () => {
    const result = UserQuestionTypeEnum.safeParse("detailed");
    expect(result.success).toBe(true);
  });

  it("should reject invalid type", () => {
    const result = UserQuestionTypeEnum.safeParse("simple");
    expect(result.success).toBe(false);
  });
});

describe("UserQuestTypeClass", () => {
  it("should validate with valid question type", () => {
    const input = { questionType: "detailed" };
    const result = UserQuestTypeClass.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing questionType", () => {
    const input = {};
    const result = UserQuestTypeClass.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// INTENT SCHEMA TESTS
// ============================================================================

describe("IntentAndQuestionTypeSchema", () => {
  it("should validate valid input", () => {
    const input = {
      questionType: "comparison",
      intents: "performance,bugs,security",
    };
    const result = IntentAndQuestionTypeSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject invalid questionType", () => {
    const input = {
      questionType: "invalid",
      intents: "performance",
    };
    const result = IntentAndQuestionTypeSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

describe("QueryAndIntentSchema", () => {
  it("should validate valid input", () => {
    const input = {
      question: "What is the performance of CMDM?",
      intent: "performance_check",
    };
    const result = QueryAndIntentSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing question", () => {
    const input = { intent: "performance_check" };
    const result = QueryAndIntentSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

describe("QueryAndIntentWithTypeSchema", () => {
  it("should validate valid input", () => {
    const input = {
      question: "Compare CMDM and CPTK",
      intent: "comparison",
      questionType: "comparison",
    };
    const result = QueryAndIntentWithTypeSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

describe("UserSubqueryWithToolsSchema", () => {
  it("should validate valid input", () => {
    const input = {
      question: "Get bugs for CMDM",
      selectedTools: ["jira_get_bugs", "datadog_query"],
    };
    const result = UserSubqueryWithToolsSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept empty selectedTools array", () => {
    const input = {
      question: "Simple question",
      selectedTools: [],
    };
    const result = UserSubqueryWithToolsSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// ISSUES COUNT SCHEMA TESTS
// ============================================================================

describe("IssuesCountNGroupSchema", () => {
  it("should validate with null values", () => {
    const input = {
      total_count_dict: null,
      project_level_counts: null,
    };
    const result = IssuesCountNGroupSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with count data", () => {
    const input = {
      total_count_dict: { critical: 2, high: 5, medium: 10 },
      project_level_counts: {
        CMDM: { critical: 1, high: 2 },
        CPTK: { critical: 1, high: 3 },
      },
    };
    const result = IssuesCountNGroupSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// STATUS AND EXPLANATION SCHEMA TESTS
// ============================================================================

describe("StatusNExplanationSchema", () => {
  it("should validate with all grades", () => {
    const grades = ["A", "B", "C", "D", "E"] as const;
    grades.forEach((grade) => {
      const input = {
        status: "Green",
        explanation: "All metrics healthy",
        grade: grade,
        metric_name: "performance",
      };
      const result = StatusNExplanationSchema.safeParse(input);
      expect(result.success).toBe(true);
    });
  });

  it("should validate with null grade", () => {
    const input = {
      status: "Yellow",
      explanation: "Some warnings",
      grade: null,
      metric_name: null,
    };
    const result = StatusNExplanationSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject invalid grade", () => {
    const input = {
      status: "Green",
      explanation: "Good",
      grade: "F",
      metric_name: null,
    };
    const result = StatusNExplanationSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// API RESPONSE MODEL SCHEMA TESTS
// ============================================================================

describe("APIResponseModelSchema", () => {
  it("should validate success response", () => {
    const input = {
      status: "success",
      projectName_fromUser: "CMDM",
      projectsData: { metrics: [1, 2, 3] },
      totalProjectCount: 1,
      issueCount: { total_count_dict: { critical: 0 }, project_level_counts: null },
      failedProjects: null,
      errorMsg: null,
      statusNExplanation: [
        { status: "Green", explanation: "All good", grade: "A", metric_name: "perf" },
      ],
    };
    const result = APIResponseModelSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate error response", () => {
    const input = {
      status: "error",
      projectName_fromUser: "Unknown",
      projectsData: null,
      totalProjectCount: 0,
      issueCount: null,
      failedProjects: ["Unknown"],
      errorMsg: "Project not found",
      statusNExplanation: null,
    };
    const result = APIResponseModelSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject invalid status", () => {
    const input = {
      status: "pending",
      projectName_fromUser: "CMDM",
      projectsData: null,
      totalProjectCount: 0,
      issueCount: null,
      failedProjects: null,
      errorMsg: null,
      statusNExplanation: null,
    };
    const result = APIResponseModelSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject non-integer totalProjectCount", () => {
    const input = {
      status: "success",
      projectName_fromUser: "CMDM",
      projectsData: null,
      totalProjectCount: 1.5,
      issueCount: null,
      failedProjects: null,
      errorMsg: null,
      statusNExplanation: null,
    };
    const result = APIResponseModelSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// SERVER RESPONSE MODEL SCHEMA TESTS
// ============================================================================

describe("ServerResponseModelSchema", () => {
  it("should validate success response with data", () => {
    const input = {
      status: "success",
      data: {
        status: "success",
        projectName_fromUser: "CMDM",
        projectsData: {},
        totalProjectCount: 1,
        issueCount: null,
        failedProjects: null,
        errorMsg: null,
        statusNExplanation: null,
      },
      required_schema: null,
      relevant_prompt: "datadog_prompt",
    };
    const result = ServerResponseModelSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate error response", () => {
    const input = {
      status: "error",
      data: null,
      required_schema: { field: "value" },
      relevant_prompt: null,
    };
    const result = ServerResponseModelSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// TOOL RESPONSE SCHEMA TESTS
// ============================================================================

describe("ToolResponseFromAgentSchema", () => {
  it("should validate successful tool response", () => {
    const input = {
      tool_name: "datadog_query_datadog_natural_language",
      tool_response: {
        status: "success",
        data: {
          status: "success",
          projectName_fromUser: "CMDM",
          projectsData: {},
          totalProjectCount: 1,
          issueCount: null,
          failedProjects: null,
          errorMsg: null,
          statusNExplanation: null,
        },
        required_schema: null,
        relevant_prompt: null,
      },
      tool_call_error: false,
    };
    const result = ToolResponseFromAgentSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate tool error response", () => {
    const input = {
      tool_name: "jira_get_bugs",
      tool_response: {
        status: "error",
        data: null,
        required_schema: null,
        relevant_prompt: null,
      },
      tool_call_error: true,
    };
    const result = ToolResponseFromAgentSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should allow optional tool_call_error", () => {
    const input = {
      tool_name: "test_tool",
      tool_response: {
        status: "success",
        data: null,
        required_schema: null,
        relevant_prompt: null,
      },
    };
    const result = ToolResponseFromAgentSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// APPLICATION STATUS RESPONSE SCHEMA TESTS
// ============================================================================

describe("ApplicationStatusResponseSchema", () => {
  it("should validate complete response", () => {
    const input = {
      status_explanation:
        "CMDM is performing well with P95 latency under 2500ms",
      overview: { metrics: { latency: 1200, errorRate: 0.5 } },
      additional_context: "No recent incidents",
      recommendations: "Continue monitoring",
    };
    const result = ApplicationStatusResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should allow any type for overview", () => {
    const input = {
      status_explanation: "Status",
      overview: "Simple string overview",
      additional_context: "Context",
      recommendations: "None",
    };
    const result = ApplicationStatusResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// WORKFLOW RESPONSE SCHEMA TESTS
// ============================================================================

describe("WorkflowResponseSchema", () => {
  it("should validate minimal response", () => {
    const input = {
      finalResponse: "CMDM is healthy",
      latencyRecod: {
        questClassify: { stepStart: 100, stepEnd: 200 },
        questDecompose: { stepStart: 200, stepEnd: 300 },
        toolSelectionAndCall: { stepStart: 300, stepEnd: 800 },
        individualResponse: { stepStart: 800, stepEnd: 1000 },
        finalAnswer: { stepStart: 1000, stepEnd: 1200 },
      },
    };
    const result = WorkflowResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.userQuesType).toBe("detailed"); // default
      expect(result.data.toolDataArray).toBeNull(); // default
      expect(result.data.chartData).toBeNull(); // default
    }
  });

  it("should validate complete response with all fields", () => {
    const input = {
      finalResponse: "Comparison of CMDM and CPTK",
      latencyRecod: {
        questClassify: { stepStart: 100, stepEnd: 200 },
        questDecompose: { stepStart: 200, stepEnd: 300 },
        toolSelectionAndCall: { stepStart: 300, stepEnd: 800 },
        individualResponse: { stepStart: 800, stepEnd: 1000 },
        finalAnswer: { stepStart: 1000, stepEnd: 1200 },
      },
      userQuesType: "comparison",
      toolDataArray: [
        { toolName: "datadog", toolData: { latency: 1200 } },
        { toolName: "jira", toolData: { bugs: 5 } },
      ],
      chartData: { type: "bar", labels: ["A", "B"], values: [1, 2] },
    };
    const result = WorkflowResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// ALL GRAPH STATE SCHEMA TESTS
// ============================================================================

describe("AllGraphStateSchema", () => {
  it("should validate with null values", () => {
    const input = {
      user_ques_decomposed: null,
      message_hist: null,
      individual_responses: null,
      all_tool_responses: null,
      final_answer: null,
    };
    const result = AllGraphStateSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with data", () => {
    const input = {
      user_ques_decomposed: ["subquery1", "subquery2"],
      message_hist: "Previous Q&A",
      individual_responses: ["response1", "response2"],
      all_tool_responses: null,
      final_answer: "Final combined answer",
    };
    const result = AllGraphStateSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// TABLE DATA SCHEMA TESTS
// ============================================================================

describe("TableDataSchema", () => {
  it("should validate valid table data", () => {
    const input = {
      format: "table",
      headers: ["application_name", "avg_latency_ms"],
      rows: [
        { application_name: "CMDM", avg_latency_ms: "1200" },
        { application_name: "CPTK", avg_latency_ms: "890" },
      ],
    };
    const result = TableDataSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate empty table", () => {
    const input = {
      format: "table",
      headers: ["col1", "col2"],
      rows: [],
    };
    const result = TableDataSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject non-literal format", () => {
    const input = {
      format: "chart", // wrong format for TableDataSchema
      headers: ["col1"],
      rows: [],
    };
    const result = TableDataSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject missing headers", () => {
    const input = {
      format: "table",
      rows: [{ col1: "val1" }],
    };
    const result = TableDataSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// CHART DATA SCHEMA TESTS
// ============================================================================

describe("ChartDataSchema", () => {
  it("should validate valid chart data", () => {
    const input = {
      format: "chart",
      chartType: "bar",
      labels: ["CMDM", "CPTK", "SFDC"],
      values: [1250, 890, 2100],
      valueColumn: "avg_latency_ms",
      labelColumn: "application_name",
    };
    const result = ChartDataSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate empty chart", () => {
    const input = {
      format: "chart",
      chartType: "bar",
      labels: [],
      values: [],
      valueColumn: "value",
      labelColumn: "name",
    };
    const result = ChartDataSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject non-literal format", () => {
    const input = {
      format: "table", // wrong format for ChartDataSchema
      chartType: "bar",
      labels: [],
      values: [],
      valueColumn: "value",
      labelColumn: "name",
    };
    const result = ChartDataSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject invalid chartType", () => {
    const input = {
      format: "chart",
      chartType: "line", // Only bar and pie are allowed
      labels: [],
      values: [],
      valueColumn: "value",
      labelColumn: "name",
    };
    const result = ChartDataSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject non-number values", () => {
    const input = {
      format: "chart",
      chartType: "bar",
      labels: ["A", "B"],
      values: ["100", "200"], // Strings instead of numbers
      valueColumn: "value",
      labelColumn: "name",
    };
    const result = ChartDataSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// USER CACHE SCHEMA TESTS
// ============================================================================

describe("UserCacheSchema", () => {
  it("should validate valid cache entry", () => {
    const input = {
      id: "uuid-123",
      user_question: "What is performance of CMDM?",
      user_answer: "CMDM is healthy",
      cache_used: 1,
      ts_last_used: 1704067200000,
      ts_epoch_expired: 1704153600000,
      ts_epoch_created: 1704067200000,
      dt_last_used: "2024-01-01T00:00:00Z",
      dt_created: "2024-01-01T00:00:00Z",
      cache_answer_id_used: "cache-id-456",
    };
    const result = UserCacheSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with null cache_answer_id_used", () => {
    const input = {
      id: "uuid-123",
      user_question: "Test",
      user_answer: "Answer",
      cache_used: 0,
      ts_last_used: 1000,
      ts_epoch_expired: 2000,
      ts_epoch_created: 1000,
      dt_last_used: "date1",
      dt_created: "date2",
      cache_answer_id_used: null,
    };
    const result = UserCacheSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject cache_used out of range", () => {
    const input = {
      id: "uuid-123",
      user_question: "Test",
      user_answer: "Answer",
      cache_used: 2, // Must be 0 or 1
      ts_last_used: 1000,
      ts_epoch_expired: 2000,
      ts_epoch_created: 1000,
      dt_last_used: "date1",
      dt_created: "date2",
      cache_answer_id_used: null,
    };
    const result = UserCacheSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject negative cache_used", () => {
    const input = {
      id: "uuid-123",
      user_question: "Test",
      user_answer: "Answer",
      cache_used: -1,
      ts_last_used: 1000,
      ts_epoch_expired: 2000,
      ts_epoch_created: 1000,
      dt_last_used: "date1",
      dt_created: "date2",
      cache_answer_id_used: null,
    };
    const result = UserCacheSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// LATENCY SCHEMAS TESTS
// ============================================================================

describe("LatencyBreakdownPerStepSchema", () => {
  it("should validate complete breakdown", () => {
    const input = {
      questClassify: { stepStart: 100, stepEnd: 200 },
      questDecompose: { stepStart: 200, stepEnd: 300 },
      toolSelectionAndCall: { stepStart: 300, stepEnd: 800 },
      individualResponse: { stepStart: 800, stepEnd: 1000 },
      finalAnswer: { stepStart: 1000, stepEnd: 1200 },
    };
    const result = LatencyBreakdownPerStepSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing steps", () => {
    const input = {
      questClassify: { stepStart: 100, stepEnd: 200 },
      // Missing other steps
    };
    const result = LatencyBreakdownPerStepSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject non-number timestamps", () => {
    const input = {
      questClassify: { stepStart: "100", stepEnd: "200" },
      questDecompose: { stepStart: 200, stepEnd: 300 },
      toolSelectionAndCall: { stepStart: 300, stepEnd: 800 },
      individualResponse: { stepStart: 800, stepEnd: 1000 },
      finalAnswer: { stepStart: 1000, stepEnd: 1200 },
    };
    const result = LatencyBreakdownPerStepSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

describe("LatencyMetricsSchema", () => {
  it("should validate complete metrics", () => {
    const input = {
      totalLatencyMs: 2500,
      timeToFirstByteMs: 1800,
      cacheLatencyMs: 50,
      workflowLatencyMs: 2000,
      streamingDurationMs: 450,
      setupOverheadMs: 100,
    };
    const result = LatencyMetricsSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with null optional fields", () => {
    const input = {
      totalLatencyMs: 100,
      timeToFirstByteMs: null,
      cacheLatencyMs: null,
      workflowLatencyMs: null,
      streamingDurationMs: null,
      setupOverheadMs: null,
    };
    const result = LatencyMetricsSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing totalLatencyMs", () => {
    const input = {
      timeToFirstByteMs: null,
      cacheLatencyMs: null,
      workflowLatencyMs: null,
      streamingDurationMs: null,
      setupOverheadMs: null,
    };
    const result = LatencyMetricsSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});
