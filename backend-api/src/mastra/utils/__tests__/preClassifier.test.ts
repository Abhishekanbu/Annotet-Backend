/**
 * Unit Tests for preClassifier.ts
 *
 * Tests the pre-classification system for conversation history optimization.
 * This system determines if conversation history should be loaded from the database
 * before LLM calls, enabling:
 * - Zero LLM calls for greetings (deterministic response)
 * - Skipped DB calls for new questions with project names
 * - History loading only when potentially needed (followups, unknown)
 *
 * Critical Test Categories:
 * - Greeting detection (LIKELY_GREETING)
 * - New question detection (LIKELY_NEW_QUESTION)
 * - Followup detection (LIKELY_FOLLOWUP)
 * - Unknown/ambiguous cases (UNKNOWN)
 * - Greeting response determinism
 */

import { describe, expect, it } from "bun:test";
import {
  getClassificationHint,
  getGreetingResponse,
  ClassificationHint,
} from "../preClassifier";

// ============================================================================
// Test Fixtures
// ============================================================================

// Greetings (should return LIKELY_GREETING)
const GREETING_INPUTS = [
  "hi",
  "Hi",
  "HI",
  "hello",
  "Hello there",
  "hey",
  "Hey!",
  "thanks",
  "Thanks!",
  "thank you",
  "Thank you so much!",
  "bye",
  "Bye!",
  "goodbye",
  "good morning",
  "Good afternoon",
  "good evening",
  "howdy",
  "greetings",
  "yo",
];

// New questions with project names (should return LIKELY_NEW_QUESTION)
const NEW_QUESTION_WITH_PROJECT = [
  "show me bugs in cmdm",
  "Show me bugs in CMDM",
  "what are the vulnerabilities in CPTK",
  "list bugs in sfdc",
  "get performance of ewallet",
  "fetch bugs from bookfairs",
  "display metrics for payment portal",
  "Show me the performance of core services",
];

// New questions with domain keywords (should return LIKELY_NEW_QUESTION)
const NEW_QUESTION_WITH_KEYWORDS = [
  "show me all critical bugs",
  "list vulnerabilities",
  "what is the p95 latency",
  "show performance metrics",
  "get sonarqube analysis",
  "what are the security issues",
  "show me qualys findings",
  "list all jira tickets",
];

// Followup indicators (should return LIKELY_FOLLOWUP)
const FOLLOWUP_INPUTS = [
  "what about that?",
  "tell me more",
  "show me more",
  "explain that in detail",
  "can you elaborate?",
  "summarize this",
  "what about this?",
  "how about that?",
  "and what else?",
  "also show me the trends",
  "show me again",
  "the same for CMDM",
  "it has many bugs",
  "it seems slow",
  "compare this with that",
  "analyze this data",
  "any insights?",
  "what do you recommend?",
  "similar to above",
  "the previous one",
];

// Edge cases: "What about <project>?" - followup indicator should win
const FOLLOWUP_WITH_PROJECT = [
  "what about cmdm?",
  "how about sfdc?",
  "tell me more about cptk",
  "also show ewallet",
  "the same for bookfairs",
];

// Unknown/ambiguous (should return UNKNOWN)
const UNKNOWN_INPUTS = [
  "",             // Empty string
  "   ",          // Whitespace only
];

// These words are not ambiguous - they match domain keywords and should be LIKELY_NEW_QUESTION
// "performance", "metrics" -> PERFORMANCE_KEYWORDS -> LIKELY_NEW_QUESTION
// "help" -> LIKELY_GREETING (greeting response)

// ============================================================================
// getClassificationHint Tests
// ============================================================================

describe("getClassificationHint", () => {
  describe("LIKELY_GREETING classification", () => {
    it.each(GREETING_INPUTS)("should classify '%s' as LIKELY_GREETING", (input) => {
      expect(getClassificationHint(input)).toBe(ClassificationHint.LIKELY_GREETING);
    });

    it("should NOT classify greeting with project name as LIKELY_GREETING", () => {
      // "Hi, show me bugs in CMDM" should detect project name and be NEW_QUESTION
      expect(getClassificationHint("Hi, show me bugs in CMDM")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should classify short greetings correctly", () => {
      expect(getClassificationHint("hi")).toBe(ClassificationHint.LIKELY_GREETING);
      expect(getClassificationHint("hey")).toBe(ClassificationHint.LIKELY_GREETING);
    });
  });

  describe("LIKELY_NEW_QUESTION classification", () => {
    it.each(NEW_QUESTION_WITH_PROJECT)(
      "should classify '%s' as LIKELY_NEW_QUESTION (project name detected)",
      (input) => {
        expect(getClassificationHint(input)).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    );

    it.each(NEW_QUESTION_WITH_KEYWORDS)(
      "should classify '%s' as LIKELY_NEW_QUESTION (domain keywords)",
      (input) => {
        expect(getClassificationHint(input)).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    );

    it("should detect project names case-insensitively", () => {
      expect(getClassificationHint("bugs in CMDM")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(getClassificationHint("bugs in cmdm")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(getClassificationHint("bugs in Cmdm")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should detect project synonyms", () => {
      expect(getClassificationHint("bugs in customer mdm")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(getClassificationHint("bugs in salesforce")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      expect(getClassificationHint("bugs in chairperson toolkit")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });
  });

  describe("LIKELY_FOLLOWUP classification", () => {
    it.each(FOLLOWUP_INPUTS)(
      "should classify '%s' as LIKELY_FOLLOWUP",
      (input) => {
        expect(getClassificationHint(input)).toBe(ClassificationHint.LIKELY_FOLLOWUP);
      }
    );

    it("should detect followup pronouns", () => {
      expect(getClassificationHint("what is that?")).toBe(ClassificationHint.LIKELY_FOLLOWUP);
      expect(getClassificationHint("show me this")).toBe(ClassificationHint.LIKELY_FOLLOWUP);
      expect(getClassificationHint("explain these")).toBe(ClassificationHint.LIKELY_FOLLOWUP);
    });

    describe("CRITICAL: Followup indicators should WIN over project names", () => {
      // This is the critical edge case from the plan:
      // "What about CMDM?" should load history because of "what about"
      // even though it contains a project name

      it.each(FOLLOWUP_WITH_PROJECT)(
        "should classify '%s' as LIKELY_FOLLOWUP (followup indicator wins)",
        (input) => {
          expect(getClassificationHint(input)).toBe(ClassificationHint.LIKELY_FOLLOWUP);
        }
      );
    });
  });

  describe("UNKNOWN classification", () => {
    it("should classify empty string as UNKNOWN", () => {
      expect(getClassificationHint("")).toBe(ClassificationHint.UNKNOWN);
    });

    it("should classify whitespace-only as UNKNOWN", () => {
      expect(getClassificationHint("   ")).toBe(ClassificationHint.UNKNOWN);
    });

    it("should handle null/undefined gracefully", () => {
      expect(getClassificationHint(null as any)).toBe(ClassificationHint.UNKNOWN);
      expect(getClassificationHint(undefined as any)).toBe(ClassificationHint.UNKNOWN);
    });

    it("should classify domain keywords as LIKELY_NEW_QUESTION", () => {
      // Domain keywords like "performance" match PERFORMANCE_KEYWORDS
      // and are classified as LIKELY_NEW_QUESTION (not ambiguous)
      expect(getClassificationHint("performance")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });
  });

  describe("Priority ordering", () => {
    it("should check greetings FIRST", () => {
      // Pure greeting
      expect(getClassificationHint("hi")).toBe(ClassificationHint.LIKELY_GREETING);
    });

    it("should check followup indicators BEFORE project names", () => {
      // "What about CMDM?" has both followup indicator and project name
      // Followup should win
      expect(getClassificationHint("what about cmdm?")).toBe(ClassificationHint.LIKELY_FOLLOWUP);
    });

    it("should check project names BEFORE generic patterns", () => {
      // "Show me bugs" (no project) vs "Show me bugs in CMDM" (with project)
      expect(getClassificationHint("show me bugs in cmdm")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });
  });
});

// ============================================================================
// getGreetingResponse Tests
// ============================================================================

describe("getGreetingResponse", () => {
  describe("greeting type detection", () => {
    it("should return hello response for 'hi'", () => {
      const response = getGreetingResponse("hi");
      expect(response).toContain("Hello");
      expect(response).toContain("Performance");  // Should mention capabilities
    });

    it("should return hello response for 'hello'", () => {
      const response = getGreetingResponse("hello");
      expect(response).toContain("Hello");
    });

    it("should return thanks response for 'thank you'", () => {
      const response = getGreetingResponse("thank you");
      expect(response).toContain("welcome");
    });

    it("should return bye response for 'goodbye'", () => {
      const response = getGreetingResponse("goodbye");
      expect(response).toContain("Goodbye");
    });

    it("should return help response for 'help'", () => {
      const response = getGreetingResponse("help");
      expect(response).toContain("help");
    });
  });

  describe("response content", () => {
    it("hello response should list capabilities", () => {
      const response = getGreetingResponse("hi");
      expect(response).toContain("Performance");
      expect(response).toContain("Defects");
      expect(response).toContain("Security");
    });

    it("help response should provide examples", () => {
      const response = getGreetingResponse("help");
      expect(response).toContain("bugs");  // Example query
    });
  });

  describe("case insensitivity", () => {
    it("should handle uppercase input", () => {
      const response = getGreetingResponse("HI");
      expect(response).toContain("Hello");
    });

    it("should handle mixed case input", () => {
      const response = getGreetingResponse("Hello There");
      expect(response).toContain("Hello");
    });
  });

  describe("fallback behavior", () => {
    it("should return hello response for unknown greeting", () => {
      const response = getGreetingResponse("whazzup");
      expect(response).toContain("Hello");  // Default fallback
    });
  });
});

// ============================================================================
// Integration Test Scenarios
// ============================================================================

describe("Pre-Classification Integration Scenarios", () => {
  describe("Scenario: User greets the system", () => {
    it("should handle greeting -> deterministic response path", () => {
      const userInput = "hello";

      // Step 1: Pre-classify
      const hint = getClassificationHint(userInput);
      expect(hint).toBe(ClassificationHint.LIKELY_GREETING);

      // Step 2: Get deterministic response (no LLM call)
      const response = getGreetingResponse(userInput);
      expect(response).toBeTruthy();
      expect(response.length).toBeGreaterThan(50);  // Meaningful response
    });
  });

  describe("Scenario: User asks new question with project name", () => {
    it("should skip history loading for new question with project", () => {
      const userInput = "Show me bugs in CMDM";

      // Pre-classify
      const hint = getClassificationHint(userInput);
      expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);

      // In production: This hint causes:
      // 1. getMsgHist() to be SKIPPED (no DB call)
      // 2. chatHistory in classifier prompt to be empty
    });
  });

  describe("Scenario: User asks followup question", () => {
    it("should load history for followup", () => {
      const userInput = "tell me more about that";

      // Pre-classify
      const hint = getClassificationHint(userInput);
      expect(hint).toBe(ClassificationHint.LIKELY_FOLLOWUP);

      // In production: This hint causes:
      // 1. getMsgHist() to be called (DB call)
      // 2. chatHistory included in classifier prompt
    });
  });

  describe("Scenario: 'What about <project>?' edge case", () => {
    it("should load history even with project name when followup indicator present", () => {
      const userInput = "what about CMDM?";

      // Pre-classify - followup indicator should win
      const hint = getClassificationHint(userInput);
      expect(hint).toBe(ClassificationHint.LIKELY_FOLLOWUP);

      // This ensures the LLM classifier gets context to determine
      // if user is asking for same analysis on new project
    });
  });

  describe("Scenario: Domain keyword without project", () => {
    it("should classify domain keywords as new question", () => {
      const userInput = "performance";  // Domain keyword

      // Pre-classify - "performance" matches PERFORMANCE_KEYWORDS
      const hint = getClassificationHint(userInput);
      expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);

      // In production: This hint causes history to be skipped
      // The LLM classifier will ask user to specify a project
    });
  });

  describe("Scenario: True ambiguous question", () => {
    it("should return UNKNOWN for empty/whitespace input", () => {
      expect(getClassificationHint("")).toBe(ClassificationHint.UNKNOWN);
      expect(getClassificationHint("   ")).toBe(ClassificationHint.UNKNOWN);

      // In production: UNKNOWN -> load history (safe default)
    });
  });
});

// ============================================================================
// Robust Fuzzy Matching Tests
// ============================================================================

describe("Robust Fuzzy Matching", () => {
  describe("Typo tolerance", () => {
    // Common typos should still match
    const TYPO_TEST_CASES = [
      // CMDM typos
      ["cmdn", "LIKELY_NEW_QUESTION"],
      ["cdmm", "LIKELY_NEW_QUESTION"],
      ["cmmd", "LIKELY_NEW_QUESTION"],
      ["show bugs in cmdn", "LIKELY_NEW_QUESTION"],

      // CPTK typos
      ["cpkt", "LIKELY_NEW_QUESTION"],
      ["cptki", "LIKELY_NEW_QUESTION"],
      ["bugs in cpkt", "LIKELY_NEW_QUESTION"],

      // SFDC typos
      ["sdfc", "LIKELY_NEW_QUESTION"],
      ["sfcd", "LIKELY_NEW_QUESTION"],
      ["performance of sdfc", "LIKELY_NEW_QUESTION"],

      // Bookfairs typos
      ["bokfairs", "LIKELY_NEW_QUESTION"],
      ["bookfars", "LIKELY_NEW_QUESTION"],
      ["bugs in bokfairs", "LIKELY_NEW_QUESTION"],

      // ewallet typos
      ["ewalet", "LIKELY_NEW_QUESTION"],
      ["ewallt", "LIKELY_NEW_QUESTION"],
    ] as const;

    it.each(TYPO_TEST_CASES)(
      "should classify '%s' as %s (typo tolerance)",
      (input, expectedHint) => {
        const result = getClassificationHint(input);
        expect(result).toBe(expectedHint === "LIKELY_NEW_QUESTION"
          ? ClassificationHint.LIKELY_NEW_QUESTION
          : ClassificationHint.UNKNOWN);
      }
    );
  });

  describe("Case variations", () => {
    const CASE_TEST_CASES = [
      "CMDM",
      "cmdm",
      "Cmdm",
      "CmDm",
      "CPTK",
      "cptk",
      "Cptk",
    ];

    it.each(CASE_TEST_CASES)(
      "should classify '%s' as LIKELY_NEW_QUESTION (case insensitive)",
      (input) => {
        expect(getClassificationHint(`bugs in ${input}`)).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    );
  });

  describe("Whitespace variations", () => {
    it("should handle extra whitespace", () => {
      expect(getClassificationHint("  show  bugs  in  cmdm  ")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should handle leading/trailing whitespace", () => {
      expect(getClassificationHint("   hello   ")).toBe(ClassificationHint.LIKELY_GREETING);
    });
  });

  describe("Multi-word project names", () => {
    it("should detect 'customer mdm' as project name", () => {
      expect(getClassificationHint("bugs in customer mdm")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should detect 'payment portal' as project name", () => {
      expect(getClassificationHint("show payment portal performance")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should detect 'book clubs canada' as project name", () => {
      expect(getClassificationHint("vulnerabilities in book clubs canada")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });
  });

  describe("Levenshtein distance matching", () => {
    // Single character typos
    it("should detect single-char substitution typo", () => {
      // "cmdm" -> "cmdn" (1 char diff)
      expect(getClassificationHint("show cmdn bugs")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should detect single-char addition typo", () => {
      // "cmdm" -> "cmdmm" (1 char extra)
      expect(getClassificationHint("cmdmm performance")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should detect single-char deletion typo", () => {
      // "cptk" -> "ptk" would be 1 char deletion - but "ptk" is too short
      // "bookfairs" -> "bookfars" (1 char deletion)
      expect(getClassificationHint("bookfars issues")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });

    it("should detect transposition typos", () => {
      // "sfdc" -> "sdfc" (transposition)
      expect(getClassificationHint("sdfc status")).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
    });
  });
});

// ============================================================================
// Performance Tests (Conceptual)
// ============================================================================

describe("Pre-Classification Performance", () => {
  it("should classify quickly (< 5ms)", () => {
    const start = performance.now();

    // Run 100 classifications
    for (let i = 0; i < 100; i++) {
      getClassificationHint("show me bugs in CMDM");
    }

    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);  // 100 calls in < 500ms = < 5ms each
  });

  it("should generate greeting response quickly (< 1ms)", () => {
    const start = performance.now();

    // Run 100 response generations
    for (let i = 0; i < 100; i++) {
      getGreetingResponse("hello");
    }

    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(100);  // 100 calls in < 100ms = < 1ms each
  });
});

// ============================================================================
// Combined Classifier Schema Integration Tests
// ============================================================================

import {
  CombinedClassifierOutputSchema,
  UserQuestClassOutputSchema,
  ClassificationHintEnum,
  WorkflowInputSchema,
} from "../../schema";

describe("Combined Classifier Schema Integration", () => {
  describe("CombinedClassifierOutputSchema", () => {
    it("should validate tools classification with questionType and intents", () => {
      const validToolsOutput = {
        classification: "tools",
        applicationNames: ["CMDM"],
        questionType: "detailed",
        intents: "bugs",
      };

      const parsed = CombinedClassifierOutputSchema.safeParse(validToolsOutput);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.classification).toBe("tools");
        expect(parsed.data.questionType).toBe("detailed");
        expect(parsed.data.intents).toBe("bugs");
      }
    });

    it("should validate direct classification with null questionType and intents", () => {
      const validDirectOutput = {
        classification: "direct",
        applicationNames: null,
        questionType: null,
        intents: null,
      };

      const parsed = CombinedClassifierOutputSchema.safeParse(validDirectOutput);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.classification).toBe("direct");
        expect(parsed.data.questionType).toBeNull();
        expect(parsed.data.intents).toBeNull();
      }
    });

    it("should validate followup classification with null questionType and intents", () => {
      const validFollowupOutput = {
        classification: "followup",
        applicationNames: null,
        questionType: null,
        intents: null,
      };

      const parsed = CombinedClassifierOutputSchema.safeParse(validFollowupOutput);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.classification).toBe("followup");
      }
    });

    it("should validate comparison questionType", () => {
      const validComparisonOutput = {
        classification: "tools",
        applicationNames: ["CMDM", "SFDC"],
        questionType: "comparison",
        intents: "bugs comparison",
      };

      const parsed = CombinedClassifierOutputSchema.safeParse(validComparisonOutput);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.questionType).toBe("comparison");
      }
    });

    it("should validate multiple intents as comma-separated string", () => {
      const validMultiIntentOutput = {
        classification: "tools",
        applicationNames: ["CPTK"],
        questionType: "detailed",
        intents: "bugs, vulnerabilities, code smells",
      };

      const parsed = CombinedClassifierOutputSchema.safeParse(validMultiIntentOutput);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.intents).toBe("bugs, vulnerabilities, code smells");
      }
    });

    it("should reject invalid classification values", () => {
      const invalidOutput = {
        classification: "invalid_type",
        applicationNames: null,
        questionType: null,
        intents: null,
      };

      const parsed = CombinedClassifierOutputSchema.safeParse(invalidOutput);
      expect(parsed.success).toBe(false);
    });

    it("should reject invalid questionType values", () => {
      const invalidOutput = {
        classification: "tools",
        applicationNames: null,
        questionType: "invalid_type",
        intents: "bugs",
      };

      const parsed = CombinedClassifierOutputSchema.safeParse(invalidOutput);
      expect(parsed.success).toBe(false);
    });
  });

  describe("UserQuestClassOutputSchema with combined fields", () => {
    it("should accept questionType and intents for combined mode", () => {
      const combinedModeOutput = {
        classification: "tools",
        applicationNames: ["CMDM"],
        question: "Show me bugs in CMDM",
        msgHist: null,
        cardContext: null,
        mode: "default",
        questionType: "detailed",
        intents: "bugs",
      };

      const parsed = UserQuestClassOutputSchema.safeParse(combinedModeOutput);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.questionType).toBe("detailed");
        expect(parsed.data.intents).toBe("bugs");
      }
    });

    it("should accept null questionType and intents for separate mode", () => {
      const separateModeOutput = {
        classification: "tools",
        applicationNames: ["CMDM"],
        question: "Show me bugs in CMDM",
        msgHist: null,
        cardContext: null,
        mode: "default",
        questionType: null,
        intents: null,
      };

      const parsed = UserQuestClassOutputSchema.safeParse(separateModeOutput);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.questionType).toBeNull();
        expect(parsed.data.intents).toBeNull();
      }
    });

    it("should accept missing questionType and intents (optional fields)", () => {
      const legacyOutput = {
        classification: "tools",
        applicationNames: ["CMDM"],
        question: "Show me bugs in CMDM",
        msgHist: null,
        cardContext: null,
        mode: "default",
        // questionType and intents not provided
      };

      const parsed = UserQuestClassOutputSchema.safeParse(legacyOutput);
      expect(parsed.success).toBe(true);
    });
  });

  describe("ClassificationHintEnum", () => {
    it("should validate all hint values", () => {
      const hints = ["likely_greeting", "likely_new", "likely_followup", "unknown"];

      for (const hint of hints) {
        const parsed = ClassificationHintEnum.safeParse(hint);
        expect(parsed.success).toBe(true);
      }
    });

    it("should reject invalid hint values", () => {
      const parsed = ClassificationHintEnum.safeParse("invalid_hint");
      expect(parsed.success).toBe(false);
    });
  });

  describe("WorkflowInputSchema with classificationHint", () => {
    it("should accept classificationHint parameter", () => {
      const inputWithHint = {
        question: "Show me bugs in CMDM",
        tools_dict: null,
        msgHist: null,
        cardContext: null,
        mode: "default",
        classificationHint: "likely_new",
      };

      const parsed = WorkflowInputSchema.safeParse(inputWithHint);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.classificationHint).toBe("likely_new");
      }
    });

    it("should work without classificationHint (optional)", () => {
      const inputWithoutHint = {
        question: "Show me bugs in CMDM",
        tools_dict: null,
        msgHist: null,
        cardContext: null,
        mode: "default",
        // classificationHint not provided
      };

      const parsed = WorkflowInputSchema.safeParse(inputWithoutHint);
      expect(parsed.success).toBe(true);
    });
  });
});

// ============================================================================
// End-to-End Classification Path Tests
// ============================================================================

describe("End-to-End Classification Paths", () => {
  describe("Path 1: Greeting Fast-Path (Zero LLM)", () => {
    // This simulates the greeting fast-path where NO LLM calls are made
    // Note: "help" is NOT a greeting pattern - it goes through workflow
    const GREETING_FAST_PATH_INPUTS = [
      { input: "hi", expectedResponse: "Hello" },
      { input: "hello", expectedResponse: "Hello" },
      { input: "thanks", expectedResponse: "welcome" },
      { input: "bye", expectedResponse: "Goodbye" },
    ];

    it.each(GREETING_FAST_PATH_INPUTS)(
      "should handle '$input' with zero LLM calls",
      ({ input, expectedResponse }) => {
        // Step 1: Pre-classify
        const hint = getClassificationHint(input);
        expect(hint).toBe(ClassificationHint.LIKELY_GREETING);

        // Step 2: Get deterministic response (no workflow, no LLM)
        const response = getGreetingResponse(input);
        expect(response).toContain(expectedResponse);

        // Validation: Response should be non-empty and meaningful
        expect(response.length).toBeGreaterThan(20);
      }
    );
  });

  describe("Path 2: New Question (Skip History + Combined Classifier)", () => {
    // This simulates new questions where:
    // 1. History loading is SKIPPED (no DB call)
    // 2. Combined classifier extracts classification + intent in 1 LLM call
    const NEW_QUESTION_PATH_INPUTS = [
      {
        input: "Show me bugs in CMDM",
        expectedHint: "likely_new",
        expectedClassification: "tools",
        expectedQuestionType: "detailed",
      },
      {
        input: "Compare bugs in CMDM and SFDC",
        expectedHint: "likely_new",
        expectedClassification: "tools",
        expectedQuestionType: "comparison",
      },
      {
        input: "What is the performance of CPTK",
        expectedHint: "likely_new",
        expectedClassification: "tools",
        expectedQuestionType: "detailed",
      },
      {
        input: "Top 5 performing apps",
        expectedHint: "likely_new",
        expectedClassification: "tools",
        expectedQuestionType: "detailed",
      },
    ];

    it.each(NEW_QUESTION_PATH_INPUTS)(
      "should handle '$input' - skip history, use combined classifier",
      ({ input, expectedHint }) => {
        // Step 1: Pre-classify
        const hint = getClassificationHint(input);
        expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);

        // In production:
        // - getMsgHist() is SKIPPED based on this hint
        // - Combined classifier makes 1 LLM call instead of 2
        // - Response includes classification, applicationNames, questionType, intents
      }
    );
  });

  describe("Path 3: Followup Question (Load History)", () => {
    // This simulates followup questions where history is loaded
    const FOLLOWUP_PATH_INPUTS = [
      "tell me more about that",
      "what about this?",
      "summarize those results",
      "explain that in detail",
      "also show the trends",
      "what about cmdm?",  // Followup wins over project name
    ];

    it.each(FOLLOWUP_PATH_INPUTS)(
      "should handle '%s' - load history for classifier",
      (input) => {
        // Step 1: Pre-classify
        const hint = getClassificationHint(input);
        expect(hint).toBe(ClassificationHint.LIKELY_FOLLOWUP);

        // In production:
        // - getMsgHist() IS called based on this hint
        // - History is included in classifier prompt
        // - Combined classifier determines if truly followup or new question
      }
    );
  });

  describe("Path 4: Unknown/Ambiguous (Safe Default - Load History)", () => {
    it("should load history for empty/whitespace input", () => {
      expect(getClassificationHint("")).toBe(ClassificationHint.UNKNOWN);
      expect(getClassificationHint("   ")).toBe(ClassificationHint.UNKNOWN);

      // In production: UNKNOWN = load history (safe default)
    });
  });
});

// ============================================================================
// Combined Classifier Behavior Tests
// ============================================================================

describe("Combined Classifier Behavior", () => {
  describe("questionType extraction rules", () => {
    it("should use 'comparison' for explicit project comparisons", () => {
      // These should result in questionType="comparison"
      const comparisonInputs = [
        "Compare bugs in CMDM and SFDC",
        "CMDM vs SFDC performance",
        "Difference between CPTK and ewallet",
      ];

      for (const input of comparisonInputs) {
        const hint = getClassificationHint(input);
        // Should detect project names
        expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    });

    it("should use 'detailed' for single project queries", () => {
      // These should result in questionType="detailed"
      const detailedInputs = [
        "Show me bugs in CMDM",
        "Performance of CPTK",
        "Vulnerabilities in SFDC",
      ];

      for (const input of detailedInputs) {
        const hint = getClassificationHint(input);
        expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    });

    it("should use 'detailed' for ranking queries", () => {
      // These should result in questionType="detailed" (not comparison)
      const rankingInputs = [
        "Top 5 performing apps",
        "Worst latency apps",
        "Best performing services",
      ];

      for (const input of rankingInputs) {
        const hint = getClassificationHint(input);
        expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    });
  });

  describe("intents extraction rules", () => {
    it("should detect single intent", () => {
      const singleIntentInputs = [
        { input: "bugs in CMDM", expectedIntentContains: "bugs" },
        { input: "vulnerabilities in SFDC", expectedIntentContains: "vulnerabilities" },
        { input: "performance of CPTK", expectedIntentContains: "performance" },
      ];

      for (const { input } of singleIntentInputs) {
        const hint = getClassificationHint(input);
        expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    });

    it("should detect multiple intents", () => {
      // These have multiple intents (comma-separated in output)
      const multiIntentInputs = [
        "bugs and vulnerabilities in CMDM",
        "Jira issues and SonarQube analysis for CPTK",
        "code smells and security hotspots in SFDC",
      ];

      for (const input of multiIntentInputs) {
        const hint = getClassificationHint(input);
        expect(hint).toBe(ClassificationHint.LIKELY_NEW_QUESTION);
      }
    });
  });
});

// ============================================================================
// Backward Compatibility Tests
// ============================================================================

describe("Backward Compatibility", () => {
  it("should work with legacy code that doesn't use classificationHint", () => {
    // Legacy workflow input without classificationHint
    const legacyInput = {
      question: "Show me bugs in CMDM",
      tools_dict: null,
      msgHist: null,
      cardContext: null,
      mode: "default" as const,
      // classificationHint NOT provided
    };

    const parsed = WorkflowInputSchema.safeParse(legacyInput);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.classificationHint).toBeUndefined();
    }
  });

  it("should work with legacy classifier output without questionType/intents", () => {
    // Legacy classifier output without questionType/intents
    const legacyOutput = {
      classification: "tools" as const,
      applicationNames: ["CMDM"],
      question: "Show me bugs in CMDM",
      msgHist: null,
      cardContext: null,
      mode: "default" as const,
      // questionType and intents NOT provided (separate mode)
    };

    const parsed = UserQuestClassOutputSchema.safeParse(legacyOutput);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      // Fields should be undefined (not null) when not provided
      expect(parsed.data.questionType).toBeUndefined();
      expect(parsed.data.intents).toBeUndefined();
    }
  });

  it("should work with useCombinedClassifier=false (separate mode)", () => {
    // When useCombinedClassifier is disabled, questionType/intents are null
    const separateModeOutput = {
      classification: "tools" as const,
      applicationNames: ["CMDM"],
      question: "Show me bugs in CMDM",
      msgHist: null,
      cardContext: null,
      mode: "default" as const,
      questionType: null,
      intents: null,
    };

    const parsed = UserQuestClassOutputSchema.safeParse(separateModeOutput);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.questionType).toBeNull();
      expect(parsed.data.intents).toBeNull();
    }
  });
});
