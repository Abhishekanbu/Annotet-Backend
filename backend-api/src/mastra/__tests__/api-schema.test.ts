/**
 * API Schema Unit Tests
 *
 * Tests for Zod schema validation in the MCP Client API layer.
 * Covers all schema definitions in api/apiSchema.ts
 */

import { describe, it, expect } from "bun:test";
import {
  GPTCacheSchema,
  EchoSchema,
  AgentRuntimeContextSchema,
  AnswerResponseSchema,
  ChatHistoryMsgSchema,
  ChatRequestSchema,
  ReportInputSchema,
  ReportResponseSchema,
  SummaryTableSchema,
  WorstAppSchema,
  SummaryTableResponseSchema,
  DeepDiveSchema,
  DeepDiveArrayAndStatusSchema,
} from "../api/apiSchema";
import { LatencyTracker } from "../latency/LatencyTracker";

// ============================================================================
// GPT CACHE SCHEMA TESTS
// ============================================================================

describe("GPTCacheSchema", () => {
  it("should validate valid cache query", () => {
    const input = { userQues: "What is the performance of CMDM?" };
    const result = GPTCacheSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing userQues", () => {
    const input = {};
    const result = GPTCacheSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject non-string userQues", () => {
    const input = { userQues: 123 };
    const result = GPTCacheSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// ECHO SCHEMA TESTS
// ============================================================================

describe("EchoSchema", () => {
  it("should validate valid echo message", () => {
    const input = { message: "Hello, World!" };
    const result = EchoSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing message", () => {
    const input = {};
    const result = EchoSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should accept empty string message", () => {
    const input = { message: "" };
    const result = EchoSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// AGENT RUNTIME CONTEXT SCHEMA TESTS
// ============================================================================

describe("AgentRuntimeContextSchema", () => {
  it("should validate with gpt-4.1 model", () => {
    const input = {
      selectedModel: "gpt-4.1",
      userTools: ["tool1", "tool2"],
      latencyTracker: null,
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with gpt-4.1-mini model", () => {
    const input = {
      selectedModel: "gpt-4.1-mini",
      userTools: null,
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with gpt-5.4-mini model", () => {
    const input = {
      selectedModel: "gpt-5.4-mini",
      userTools: null,
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with gemini-2.5-pro model", () => {
    const input = {
      selectedModel: "gemini-2.5-pro",
      userTools: [],
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with gemini-2.5-flash model", () => {
    const input = {
      selectedModel: "gemini-2.5-flash",
      userTools: ["tool1"],
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with claude-sonnet-4 model", () => {
    const input = {
      selectedModel: "claude-sonnet-4",
      userTools: null,
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject invalid model name", () => {
    const input = {
      selectedModel: "gpt-5",
      userTools: null,
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should validate with LatencyTracker instance", () => {
    const tracker = new LatencyTracker();
    const input = {
      selectedModel: "gpt-4.1",
      userTools: null,
      latencyTracker: tracker,
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with undefined latencyTracker", () => {
    const input = {
      selectedModel: "gpt-4.1",
      userTools: null,
      // latencyTracker omitted
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject invalid latencyTracker type", () => {
    const input = {
      selectedModel: "gpt-4.1",
      userTools: null,
      latencyTracker: { fake: "tracker" },
    };
    const result = AgentRuntimeContextSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// ANSWER RESPONSE SCHEMA TESTS
// ============================================================================

describe("AnswerResponseSchema", () => {
  it("should validate successful response", () => {
    const input = {
      user_input: "What is performance of CMDM?",
      conversation_id: "conv-123",
      chat_id: "chat-456",
      response: [{ type: "text", content: "CMDM is healthy" }],
      is_response_success: true,
    };
    const result = AnswerResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate failed response", () => {
    const input = {
      user_input: "Invalid query",
      conversation_id: "conv-123",
      chat_id: "chat-456",
      response: [],
      is_response_success: false,
    };
    const result = AnswerResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept empty response array", () => {
    const input = {
      user_input: "Test",
      conversation_id: "conv-1",
      chat_id: "chat-1",
      response: [],
      is_response_success: true,
    };
    const result = AnswerResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing required fields", () => {
    const input = {
      user_input: "Test",
      // Missing other fields
    };
    const result = AnswerResponseSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// CHAT HISTORY MESSAGE SCHEMA TESTS
// ============================================================================

describe("ChatHistoryMsgSchema", () => {
  it("should validate basic message", () => {
    const input = {
      question: "What is CMDM?",
      answer: "CMDM is Customer Master Data Management",
    };
    const result = ChatHistoryMsgSchema.safeParse(input);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.toolDataArray).toBeNull(); // default
    }
  });

  it("should validate with toolDataArray", () => {
    const input = {
      question: "Show me bugs",
      answer: "Found 5 bugs",
      toolDataArray: [{ toolName: "jira", toolData: { count: 5 } }],
    };
    const result = ChatHistoryMsgSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate with null toolDataArray", () => {
    const input = {
      question: "Test",
      answer: "Response",
      toolDataArray: null,
    };
    const result = ChatHistoryMsgSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing question", () => {
    const input = {
      answer: "Response",
    };
    const result = ChatHistoryMsgSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject missing answer", () => {
    const input = {
      question: "Test",
    };
    const result = ChatHistoryMsgSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// CHAT REQUEST SCHEMA TESTS
// ============================================================================

describe("ChatRequestSchema", () => {
  it("should validate minimal request", () => {
    const input = {
      user_input: "What is the performance of CMDM?",
    };
    const result = ChatRequestSchema.safeParse(input);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.user_email).toBe("email_test_user");
      expect(result.data.user_role).toBe("admin");
      expect(result.data.model_name).toBe("gemini-2.5-flash");
      expect(result.data.conversation_id).toBe("default_conversation");
    }
  });

  it("should validate complete request", () => {
    const input = {
      user_input: "What is the performance of CMDM?",
      user_email: "test@demo.com",
      session_id: "session-123",
      user_role: "developer",
      conversation_id: "conv-456",
      model_name: "gpt-4.1",
    };
    const result = ChatRequestSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate all supported model names", () => {
    const models = [
      "gpt-4.1",
      "gpt-4.1-mini",
      "gpt-5.4-mini",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "claude-sonnet-4",
    ];

    models.forEach((model) => {
      const input = {
        user_input: "Test",
        model_name: model,
      };
      const result = ChatRequestSchema.safeParse(input);
      expect(result.success).toBe(true);
    });
  });

  it("should reject invalid model name", () => {
    const input = {
      user_input: "Test",
      model_name: "gpt-3.5-turbo",
    };
    const result = ChatRequestSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject missing user_input", () => {
    const input = {
      model_name: "gpt-4.1",
    };
    const result = ChatRequestSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject empty user_input", () => {
    const input = {
      user_input: "",
    };
    const result = ChatRequestSchema.safeParse(input);
    // Empty strings should be rejected for security (prevents empty queries)
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// REPORT INPUT SCHEMA TESTS
// ============================================================================

describe("ReportInputSchema", () => {
  it("should validate valid input", () => {
    const input = {
      teamName: "Customer Engineering",
      channelEmail: "ce-team@demo.com",
      projectNames: ["cmdm", "sfdc", "cptk"],
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.last_n_days).toBe(30); // default
    }
  });

  it("should validate with custom last_n_days", () => {
    const input = {
      teamName: "Test Team",
      channelEmail: "test@example.com",
      projectNames: ["project1"],
      last_n_days: 7,
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.last_n_days).toBe(7);
    }
  });

  it("should reject empty teamName", () => {
    const input = {
      teamName: "",
      channelEmail: "test@example.com",
      projectNames: ["project1"],
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject invalid email", () => {
    const input = {
      teamName: "Test Team",
      channelEmail: "not-an-email",
      projectNames: ["project1"],
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject empty projectNames array", () => {
    const input = {
      teamName: "Test Team",
      channelEmail: "test@example.com",
      projectNames: [],
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject empty project name in array", () => {
    const input = {
      teamName: "Test Team",
      channelEmail: "test@example.com",
      projectNames: ["valid", ""],
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject last_n_days below minimum", () => {
    const input = {
      teamName: "Test Team",
      channelEmail: "test@example.com",
      projectNames: ["project1"],
      last_n_days: 0,
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should reject last_n_days above maximum", () => {
    const input = {
      teamName: "Test Team",
      channelEmail: "test@example.com",
      projectNames: ["project1"],
      last_n_days: 366,
    };
    const result = ReportInputSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it("should accept last_n_days at boundaries", () => {
    // Min boundary
    const minInput = {
      teamName: "Test Team",
      channelEmail: "test@example.com",
      projectNames: ["project1"],
      last_n_days: 1,
    };
    expect(ReportInputSchema.safeParse(minInput).success).toBe(true);

    // Max boundary
    const maxInput = {
      teamName: "Test Team",
      channelEmail: "test@example.com",
      projectNames: ["project1"],
      last_n_days: 365,
    };
    expect(ReportInputSchema.safeParse(maxInput).success).toBe(true);
  });
});

// ============================================================================
// REPORT RESPONSE SCHEMA TESTS
// ============================================================================

describe("ReportResponseSchema", () => {
  it("should validate success response", () => {
    const input = {
      status: "success",
      data: { report: "Generated report content" },
    };
    const result = ReportResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should validate error response", () => {
    const input = {
      status: "error",
      data: null,
    };
    const result = ReportResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject invalid status", () => {
    const input = {
      status: "pending",
      data: null,
    };
    const result = ReportResponseSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// SUMMARY TABLE SCHEMA TESTS
// ============================================================================

describe("SummaryTableSchema", () => {
  it("should validate complete summary", () => {
    const input = {
      appName: "CMDM",
      owner: "Customer Engineering",
      functionalGrade: "A",
      performanceGrade: "A",
      operationalGrade: "B",
      codequalityGrade: "A",
      securityGrade: "B",
    };
    const result = SummaryTableSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept various grade formats", () => {
    const input = {
      appName: "CPTK",
      owner: "Bookfairs",
      functionalGrade: "N/A",
      performanceGrade: "Green",
      operationalGrade: "Yellow",
      codequalityGrade: "-",
      securityGrade: "Red",
    };
    const result = SummaryTableSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should reject missing fields", () => {
    const input = {
      appName: "CMDM",
      owner: "Team",
      // Missing grade fields
    };
    const result = SummaryTableSchema.safeParse(input);
    expect(result.success).toBe(false);
  });
});

// ============================================================================
// WORST APP SCHEMA TESTS
// ============================================================================

describe("WorstAppSchema", () => {
  it("should validate valid input", () => {
    const input = {
      appName: "ProblematicApp",
      counts: { critical: 5, high: 10, medium: 20 },
    };
    const result = WorstAppSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept empty counts", () => {
    const input = {
      appName: "CleanApp",
      counts: {},
    };
    const result = WorstAppSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// SUMMARY TABLE RESPONSE SCHEMA TESTS
// ============================================================================

describe("SummaryTableResponseSchema", () => {
  it("should validate complete response", () => {
    const input = {
      summaryTableData: {
        appName: "CMDM",
        owner: "Team",
        functionalGrade: "A",
        performanceGrade: "A",
        operationalGrade: "A",
        codequalityGrade: "A",
        securityGrade: "A",
      },
      projectIssueCounts: {
        CMDM: { bugs: 2, vulnerabilities: 1 },
        CPTK: { bugs: 5, vulnerabilities: 3 },
      },
    };
    const result = SummaryTableResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept empty projectIssueCounts", () => {
    const input = {
      summaryTableData: {
        appName: "CMDM",
        owner: "Team",
        functionalGrade: "A",
        performanceGrade: "A",
        operationalGrade: "A",
        codequalityGrade: "A",
        securityGrade: "A",
      },
      projectIssueCounts: {},
    };
    const result = SummaryTableResponseSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// DEEP DIVE SCHEMA TESTS
// ============================================================================

describe("DeepDiveSchema", () => {
  it("should validate valid deep dive", () => {
    const input = {
      metric: "P95 Latency",
      status: "Green",
      details: "Latency is within acceptable range at 1200ms",
    };
    const result = DeepDiveSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept empty strings", () => {
    const input = {
      metric: "",
      status: "",
      details: "",
    };
    const result = DeepDiveSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

describe("DeepDiveArrayAndStatusSchema", () => {
  it("should validate valid response", () => {
    const input = {
      status: "Green",
      data: [
        { metric: "Latency", status: "Green", details: "Good" },
        { metric: "Errors", status: "Yellow", details: "Some warnings" },
      ],
    };
    const result = DeepDiveArrayAndStatusSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it("should accept empty data array", () => {
    const input = {
      status: "Unknown",
      data: [],
    };
    const result = DeepDiveArrayAndStatusSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// ============================================================================
// INTEGRATION / COMBINED SCHEMA TESTS
// ============================================================================

describe("Schema Integration", () => {
  it("should validate complete chat flow schemas", () => {
    // 1. Chat request comes in
    const chatRequest = {
      user_input: "What are the critical bugs in CPTK?",
      user_email: "dev@demo.com",
      model_name: "gpt-4.1",
      conversation_id: "conv-001",
    };
    expect(ChatRequestSchema.safeParse(chatRequest).success).toBe(true);

    // 2. History message created
    const historyMsg = {
      question: chatRequest.user_input,
      answer: "CPTK has 3 critical bugs...",
      toolDataArray: [{ toolName: "jira", toolData: { count: 3 } }],
    };
    expect(ChatHistoryMsgSchema.safeParse(historyMsg).success).toBe(true);

    // 3. Answer response returned
    const answerResponse = {
      user_input: chatRequest.user_input,
      conversation_id: chatRequest.conversation_id,
      chat_id: "chat-001",
      response: [historyMsg],
      is_response_success: true,
    };
    expect(AnswerResponseSchema.safeParse(answerResponse).success).toBe(true);
  });

  it("should validate complete report flow schemas", () => {
    // 1. Report request comes in
    const reportRequest = {
      teamName: "Engineering",
      channelEmail: "eng-team@demo.com",
      projectNames: ["cmdm", "cptk"],
      last_n_days: 14,
    };
    expect(ReportInputSchema.safeParse(reportRequest).success).toBe(true);

    // 2. Summary table generated
    const summaryTable = {
      appName: "CMDM",
      owner: "Engineering",
      functionalGrade: "A",
      performanceGrade: "B",
      operationalGrade: "A",
      codequalityGrade: "A",
      securityGrade: "B",
    };
    expect(SummaryTableSchema.safeParse(summaryTable).success).toBe(true);

    // 3. Deep dives generated
    const deepDive = {
      status: "Green",
      data: [
        { metric: "P95 Latency", status: "Green", details: "1200ms avg" },
        { metric: "Error Rate", status: "Yellow", details: "2.5% errors" },
      ],
    };
    expect(DeepDiveArrayAndStatusSchema.safeParse(deepDive).success).toBe(true);

    // 4. Report response returned
    const reportResponse = {
      status: "success",
      data: { summaryTable, deepDive },
    };
    expect(ReportResponseSchema.safeParse(reportResponse).success).toBe(true);
  });
});
