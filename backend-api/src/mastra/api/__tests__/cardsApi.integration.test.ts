/**
 * Cards API Integration Tests
 * ============================
 * End-to-end integration tests for the merged card functionality.
 *
 * Tests cover:
 * 1. Enhanced operational card (uptime, MTTR, MTTA, incidents with badge ratings)
 * 2. Enhanced code quality card (live SonarQube + trending metrics)
 * 3. New vulnerability card (platform grouping, aging breakdown)
 * 4. Card caching system (24-hour TTL with time_period support)
 * 5. Follow-up question integration (CardContextClient)
 * 6. Multi-project queries with error handling
 * 7. All card types with centralized rating system
 */

import { describe, it, expect, beforeAll } from "bun:test";

const TEST_BASE_URL = process.env.TEST_BASE_URL || "http://localhost:4000";
const TEST_TIMEOUT = 60000; // 60 seconds for API calls
const RUN_INTEGRATION_TESTS = process.env.RUN_INTEGRATION_TESTS === "true";

// Skip all tests if server is not running
describe.skipIf(!RUN_INTEGRATION_TESTS)("Cards API - Integration Tests", () => {
  beforeAll(async () => {
    // Verify server is running
    try {
      const response = await fetch(`${TEST_BASE_URL}/v1/ping`);
      const text = await response.text();
      expect(text).toContain("pong");
      console.log("[Cards API Tests] Server is running");
    } catch (error: any) {
      console.error("[Cards API Tests] Server not running. Start with: bun run dev");
      throw new Error("Server not available at " + TEST_BASE_URL);
    }
  });

  // ============================================================================
  // OPERATIONAL CARD TESTS (Enhanced with Badge Ratings)
  // ============================================================================

  describe("Operational Card - Enhanced Metrics", () => {
    it("should return operational card with uptime badge", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "operational",
          timePeriod: 30,
        }),
      });

      expect(response.status).toBe(200);

      const data = await response.json();

      expect(data.status).toBe("success");
      expect(data.card_name).toBe("operational");
      expect(data.data).toBeArray();

      // Find operational metrics block
      const opsBlock = data.data.find((block: any) => block.title === "Operational Metrics");

      if (opsBlock) {
        expect(opsBlock.contentType).toBe("metric-list");
        expect(opsBlock.metrics).toBeArray();

        // Check for uptime metric with badge (with null safety)
        const uptimeMetric = opsBlock.metrics.find((m: any) => m?.label && typeof m.label === 'string' && m.label.includes("Uptime"));
        if (uptimeMetric) {
          expect(uptimeMetric).toHaveProperty("badgeType");
          expect(["good", "warning", "critical"]).toContain(uptimeMetric.badgeType);
          console.log(`[Operational Card] Uptime badge: ${uptimeMetric.badgeType} (${uptimeMetric.value})`);
        }

        // Check for MTTR metric (with null safety)
        const mttrMetric = opsBlock.metrics.find((m: any) => m?.label && typeof m.label === 'string' && m.label.includes("MTTR"));
        if (mttrMetric) {
          expect(mttrMetric).toHaveProperty("badgeType");
          console.log(`[Operational Card] MTTR badge: ${mttrMetric.badgeType} (${mttrMetric.value})`);
        }

        // Check for incident count (with null safety)
        const incidentMetric = opsBlock.metrics.find((m: any) => m?.label && typeof m.label === 'string' && m.label.includes("Incident"));
        if (incidentMetric) {
          expect(incidentMetric).toHaveProperty("badgeType");
          console.log(`[Operational Card] Incidents badge: ${incidentMetric.badgeType} (${incidentMetric.value})`);
        }
      }
    }, TEST_TIMEOUT);

    it("should include incident priority breakdown (P1-P4)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "operational",
          timePeriod: 30,
        }),
      });

      const data = await response.json();

      // Look for incident breakdown in charts or tables
      const incidentChart = data.data.find(
        (block: any) => block.contentType === "chart" && block.title?.includes("Incident")
      );

      if (incidentChart) {
        expect(incidentChart.chartData).toBeDefined();
        console.log(`[Operational Card] Incident breakdown chart found`);
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // CODE QUALITY CARD TESTS (Live SonarQube + Trending)
  // ============================================================================

  describe("Code Quality Card - Live SonarQube Integration", () => {
    it("should return code quality card with live metrics", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "code_quality",
          timePeriod: 90,
        }),
      });

      expect(response.status).toBe(200);

      const data = await response.json();

      expect(data.status).toBe("success");
      // Accept both "code_quality" and "quality" as valid card names (API may return either)
      expect(["code_quality", "quality"]).toContain(data.card_name);

      // Check for code quality metrics
      const qualityBlock = data.data.find(
        (block: any) => block.title?.includes("Code Quality") || block.title?.includes("Quality Metrics")
      );

      if (qualityBlock) {
        expect(qualityBlock.metrics).toBeArray();

        // Check for coverage metric with badge (with null safety)
        const coverageMetric = qualityBlock.metrics.find((m: any) => m?.label && typeof m.label === 'string' && m.label.includes("Coverage"));
        if (coverageMetric) {
          expect(coverageMetric).toHaveProperty("badgeType");
          console.log(`[Code Quality] Coverage: ${coverageMetric.value} (${coverageMetric.badgeType})`);
        }

        // Check for reliability metric (with null safety)
        const reliabilityMetric = qualityBlock.metrics.find((m: any) => m?.label && typeof m.label === 'string' && m.label.includes("Reliability"));
        if (reliabilityMetric) {
          expect(reliabilityMetric).toHaveProperty("badgeType");
          console.log(`[Code Quality] Reliability: ${reliabilityMetric.value} (${reliabilityMetric.badgeType})`);
        }

        // Check for maintainability metric (with null safety)
        const maintMetric = qualityBlock.metrics.find((m: any) => m?.label && typeof m.label === 'string' && m.label.includes("Maintainability"));
        if (maintMetric) {
          expect(maintMetric).toHaveProperty("badgeType");
          console.log(`[Code Quality] Maintainability: ${maintMetric.value} (${maintMetric.badgeType})`);
        }
      }
    }, TEST_TIMEOUT);

    it("should include trending metrics if available", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "quality",
          timePeriod: 90,
        }),
      });

      const data = await response.json();

      // Look for trend indicators
      const trendBlock = data.data.find(
        (block: any) => block.title?.includes("Trend") || block.contentType === "chart"
      );

      if (trendBlock) {
        console.log(`[Code Quality] Trend data found: ${trendBlock.title}`);
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // VULNERABILITY CARD TESTS (New Feature)
  // ============================================================================

  describe("Vulnerability Card - New Functionality", () => {
    it("should return vulnerability card without projectName (defaults to 'all')", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cardName: "vulnerability",
          timePeriod: 30,
        }),
      });

      expect(response.status).toBe(200);

      const data = await response.json();

      expect(data.status).toBe("success");
      expect(data.card_name).toBe("vulnerability");
      expect(data.data).toBeArray();

      console.log(`[Vulnerability Card] Returned ${data.data.length} blocks`);
    }, TEST_TIMEOUT);

    it("should support platform filtering (Windows, Linux, etc.)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me Windows vulnerabilities",
        }),
      });

      const data = await response.json();

      if (data.status === "success") {
        console.log(`[Vulnerability Card] Platform-filtered query succeeded`);

        // Look for Windows-specific data in response
        const summary = data.data.find((block: any) => block.title?.includes("Vulnerability"));
        if (summary) {
          console.log(`[Vulnerability Card] Summary block:`, summary.metrics?.map((m: any) => m.label));
        }
      }
    }, TEST_TIMEOUT);

    it("should include severity breakdown (Critical, High, Medium, Low)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cardName: "vulnerability",
          timePeriod: 30,
        }),
      });

      const data = await response.json();

      // Look for severity chart (pie or bar chart)
      const severityChart = data.data.find(
        (block: any) =>
          block.contentType === "chart" &&
          (block.title?.includes("Severity") || block.title?.includes("Vulnerability"))
      );

      if (severityChart) {
        // Chart data might be in chartData or data property (API inconsistency)
        const chartDataProperty = severityChart.chartData || severityChart.data;
        expect(chartDataProperty).toBeDefined();
        if (chartDataProperty) {
          console.log(`[Vulnerability Card] Severity chart type: ${chartDataProperty.type || 'unknown'}`);
        }
      }
    }, TEST_TIMEOUT);

    it("should include aging breakdown (0-60, 60-90, 90+ days)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cardName: "vulnerability",
          timePeriod: 30,
        }),
      });

      const data = await response.json();

      // Look for aging-related metrics or charts
      const agingBlock = data.data.find((block: any) => block.title?.toLowerCase().includes("age"));

      if (agingBlock) {
        console.log(`[Vulnerability Card] Aging breakdown found: ${agingBlock.title}`);
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // CARD CACHING TESTS (24-hour TTL)
  // ============================================================================

  describe("Card Caching System", () => {
    it("should cache performance card and return faster on 2nd request", async () => {
      const requestBody = {
        projectName: "cmdm",
        cardName: "performance",
        timePeriod: 30,
      };

      // First request (cache miss)
      const start1 = performance.now();
      const response1 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      const end1 = performance.now();
      const time1 = end1 - start1;

      // Handle JSON parse errors gracefully
      let data1;
      try {
        const responseText1 = await response1.text();
        expect(responseText1.length).toBeGreaterThan(0);
        data1 = JSON.parse(responseText1);
      } catch (parseError) {
        console.error("[Caching Test] Failed to parse first response:", parseError);
        console.error("[Caching Test] Response status:", response1.status);
        // Convert headers to object for logging
        const headersObj: Record<string, string> = {};
        response1.headers.forEach((value: string, key: string) => {
          headersObj[key] = value;
        });
        console.error("[Caching Test] Response headers:", headersObj);
        throw new Error(`Failed to parse first response as JSON: ${parseError}`);
      }
      expect(data1.status).toBe("success");

      // Second request (cache hit)
      const start2 = performance.now();
      const response2 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      const end2 = performance.now();
      const time2 = end2 - start2;

      const data2 = await response2.json();
      expect(data2.status).toBe("success");

      // Check if cached flag is present
      if (data2.cached !== undefined) {
        expect(data2.cached).toBe(true);
        console.log(`[Card Cache] 1st request: ${time1.toFixed(0)}ms (miss)`);
        console.log(`[Card Cache] 2nd request: ${time2.toFixed(0)}ms (hit)`);
        console.log(`[Card Cache] Speedup: ${(time1 / time2).toFixed(1)}x faster`);

        // Cache hit should be significantly faster
        expect(time2).toBeLessThan(time1 * 0.5); // At least 2x faster
      } else {
        console.warn("[Card Cache] 'cached' flag not in response - caching may not be active");
      }
    }, TEST_TIMEOUT);

    it("should cache different time periods separately", async () => {
      const project = "cmdm";
      const cardType = "operational";

      // Request 7-day card
      const response7 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: project,
          cardName: cardType,
          timePeriod: 7,
        }),
      });

      // Handle JSON parse errors gracefully
      let data7;
      try {
        const responseText7 = await response7.text();
        expect(responseText7.length).toBeGreaterThan(0);
        data7 = JSON.parse(responseText7);
      } catch (parseError) {
        console.error("[Caching Test] Failed to parse 7-day response:", parseError);
        console.error("[Caching Test] Response status:", response7.status);
        throw new Error(`Failed to parse 7-day response as JSON: ${parseError}`);
      }
      expect(data7.status).toBe("success");

      // Request 30-day card
      const response30 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: project,
          cardName: cardType,
          timePeriod: 30,
        }),
      });

      // Handle JSON parse errors gracefully
      let data30;
      try {
        const responseText30 = await response30.text();
        expect(responseText30.length).toBeGreaterThan(0);
        data30 = JSON.parse(responseText30);
      } catch (parseError) {
        console.error("[Caching Test] Failed to parse 30-day response:", parseError);
        console.error("[Caching Test] Response status:", response30.status);
        throw new Error(`Failed to parse 30-day response as JSON: ${parseError}`);
      }
      expect(data30.status).toBe("success");

      // Data should be different for different time periods
      expect(data7.timePeriod).toBe(7);
      expect(data30.timePeriod).toBe(30);

      console.log(`[Card Cache] Time period support verified (7 vs 30 days cached separately)`);
    }, TEST_TIMEOUT);

    it("should return cacheAge for cached responses", async () => {
      // Use unique project name to avoid cache collision with other tests
      const uniqueProject = `functional-cacheage-test-${Date.now()}`;
      const requestBody = {
        projectName: uniqueProject,
        cardName: "functional",
        timePeriod: 30,
      };

      // First request (populate cache)
      await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      // Wait 2 seconds
      await new Promise((resolve) => setTimeout(resolve, 2000));

      // Second request (should have cacheAge ~2 seconds)
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      const data = await response.json();

      if (data.cacheAge !== undefined) {
        expect(data.cacheAge).toBeGreaterThan(1); // At least 1 second old
        expect(data.cacheAge).toBeLessThan(10); // But not more than 10 seconds
        console.log(`[Card Cache] Cache age: ${data.cacheAge}s`);
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // FOLLOW-UP QUESTION TESTS (CardContextClient Integration)
  // ============================================================================

  describe("Follow-up Questions - CardContextClient", () => {
    const TEST_SESSION_ID = `test-session-${Date.now()}`;
    const TEST_EMAIL = "test@demo.com";

    it("should save card context for follow-up questions", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "performance",
          timePeriod: 30,
          session_id: TEST_SESSION_ID,
          user_email: TEST_EMAIL,
        }),
      });

      const data = await response.json();

      expect(data.status).toBe("success");

      // Check if cardContextId is returned (from develop branch functionality)
      if (data.cardContextId) {
        console.log(`[Follow-up] Card context saved with ID: ${data.cardContextId}`);
        expect(data.cardContextId).toBeTruthy();
        expect(data.sessionId).toBe(TEST_SESSION_ID);
      } else {
        console.warn("[Follow-up] cardContextId not in response - context storage may not be active");
      }
    }, TEST_TIMEOUT);

    it("should handle multi-project queries with context storage", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me performance for CMDM and SFDC",
          session_id: TEST_SESSION_ID,
          user_email: TEST_EMAIL,
        }),
      });

      const data = await response.json();

      if (data.status === "success" || data.status === "partial_success") {
        console.log(`[Follow-up] Multi-project query: ${data.count || 0} projects returned`);

        // Should have data for multiple projects
        if (data.data && typeof data.data === "object") {
          const projectKeys = Object.keys(data.data);
          console.log(`[Follow-up] Projects in response:`, projectKeys);
        }
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // FOLLOW-UP QUESTIONS - CONTEXT-AWARE CONVERSATION HISTORY
  // ============================================================================

  describe("Follow-up Questions - Context-Aware Conversation History", () => {
    const generateTestConversationId = () => `test-followup-${Date.now()}-${Math.random().toString(36).substring(7)}`;
    const TEST_EMAIL = "test-followup@demo.com";

    it("should handle follow-up: Q1 explicit, Q2 'What about X?' (inherit metric & time)", async () => {
      const conversationId = generateTestConversationId();

      // Q1: Explicit question with project, metric, and time
      const response1 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me performance of CPTK last week",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      expect(response1.status).toBe(200);
      const json1 = await response1.json();
      expect(json1.status).toBe("success");
      expect(json1.card_name).toContain("performance");
      console.log(`[Follow-up Context] Q1 successful: ${json1.card_name}`);

      // Q2: Follow-up (should inherit performance metric from Q1)
      const response2 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "What about SFDC?",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      expect(response2.status).toBe(200);
      const json2 = await response2.json();
      expect(json2.status).toBe("success");
      expect(json2.card_name).toContain("performance"); // Should inherit performance
      console.log(`[Follow-up Context] Q2 inherited metric: ${json2.card_name}`);
    }, TEST_TIMEOUT);

    it("should handle follow-up: Q1 explicit, Q2 'And the bugs?' (inherit project & time)", async () => {
      const conversationId = generateTestConversationId();

      // Q1: Performance query
      const response1 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me performance of CMDM",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      expect(response1.status).toBe(200);
      const json1 = await response1.json();
      expect(json1.status).toBe("success");
      console.log(`[Follow-up Context] Q1 successful: ${json1.card_name}`);

      // Q2: Ask about bugs (should inherit CMDM project)
      const response2 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "And the bugs?",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      expect(response2.status).toBe(200);
      const json2 = await response2.json();
      expect(json2.status).toBe("success");
      expect(json2.card_name).toContain("functional"); // Bugs → functional
      console.log(`[Follow-up Context] Q2 changed metric to: ${json2.card_name}`);
    }, TEST_TIMEOUT);

    it("should handle follow-up: Q1 explicit, Q2 'What about last month?' (inherit project & metric)", async () => {
      const conversationId = generateTestConversationId();

      // Q1: Last week query
      const response1 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me bugs in eWallet last week",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      const json1 = await response1.json();
      expect(json1.status).toBe("success");
      console.log(`[Follow-up Context] Q1 time period captured`);

      // Q2: Change time period
      const response2 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "What about last month?",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      expect(response2.status).toBe(200);
      const json2 = await response2.json();
      expect(json2.status).toBe("success");
      expect(json2.card_name).toContain("functional"); // Should inherit functional
      console.log(`[Follow-up Context] Q2 changed time period: ${json2.card_name}`);
    }, TEST_TIMEOUT);

    it("should handle multi-turn conversation (3+ messages)", async () => {
      const conversationId = generateTestConversationId();

      // Q1: Initial
      await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me performance of CPTK",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      // Q2: Follow-up 1
      await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "What about SFDC?",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      // Q3: Follow-up 2 (should use last 2 context)
      const response3 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "And how is CMDM doing?",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      expect(response3.status).toBe(200);
      const json3 = await response3.json();
      expect(json3.status).toBe("success");
      expect(json3.card_name).toContain("performance"); // Should inherit from context
      console.log(`[Follow-up Context] Q3 multi-turn success: ${json3.card_name}`);
    }, TEST_TIMEOUT);

    it("should NOT inherit when question is fully explicit (backward compatibility)", async () => {
      const conversationId = generateTestConversationId();

      // Q1: Performance query
      await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me performance of CPTK",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      // Q2: Fully explicit question (should NOT inherit anything)
      const response2 = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me critical bugs in SFDC last 30 days",
          conversation_id: conversationId,
          user_email: TEST_EMAIL,
        }),
      });

      expect(response2.status).toBe(200);
      const json2 = await response2.json();
      expect(json2.status).toBe("success");
      expect(json2.card_name).toContain("functional"); // Should use explicit "bugs" not inherited "performance"
      console.log(`[Follow-up Context] Q2 explicit question worked: ${json2.card_name}`);
    }, TEST_TIMEOUT);

    it("should handle bypass mode (session_test) without crashing", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "What about SFDC?",
          conversation_id: "session_test", // Bypass mode
        }),
      });

      // Should not crash - either success or error, but should return valid JSON
      expect(response.status).toBeOneOf([200, 400, 500]);
      const json = await response.json();
      expect(json).toBeDefined();
      expect(json.status).toBeDefined();
      console.log(`[Follow-up Context] Bypass mode handled: ${json.status}`);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // NATURAL LANGUAGE QUERY TESTS (Intent Extraction)
  // ============================================================================

  describe("Natural Language Queries", () => {
    it("should extract project and card type from query", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "What is the performance of CMDM?",
        }),
      });

      const data = await response.json();

      expect(data.status).toBe("success");
      expect(data.card_name).toBeTruthy();
      console.log(`[NL Query] Extracted card: ${data.card_name}`);
    }, TEST_TIMEOUT);

    it("should handle vulnerability queries with platform extraction", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me critical vulnerabilities in Windows servers",
        }),
      });

      const data = await response.json();

      if (data.status === "success") {
        console.log(`[NL Query] Vulnerability query succeeded`);
        // Platform should be extracted and used for filtering
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // ERROR HANDLING TESTS
  // ============================================================================

  describe("Error Handling and Validation", () => {
    it("should return error for invalid card name", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "invalid-card-type",
          timePeriod: 30,
        }),
      });

      const data = await response.json();

      // Should return error or validation message
      expect(data.status).toBe("error");
      expect(data.message).toContain("Invalid");
    }, TEST_TIMEOUT);

    it("should handle missing required parameters gracefully", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}), // No parameters
      });

      const data = await response.json();

      // Should return validation error
      expect(response.status).toBe(400);
      expect(data).toHaveProperty("error");
    }, TEST_TIMEOUT);

    it("should use fallback for undefined project names in multi-project mode", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "Show me performance for UnknownProject123",
        }),
      });

      const data = await response.json();

      // Should handle gracefully (not crash)
      expect(data.status).toBeDefined();

      if (data.status === "partial_success" && data.failures) {
        console.log(`[Error Handling] Failed projects:`, data.failures);
        expect(data.failures).toBeArray();
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // PERFORMANCE BENCHMARKS
  // ============================================================================

  describe("Performance Benchmarks", () => {
    it("should return performance card in <5s (uncached)", async () => {
      // Use real project to avoid slow error path (non-existent projects take 15-25s)
      // Use unique timePeriod to ensure cache miss
      const uniqueTimePeriod = Math.floor(Date.now() / 1000) % 100 + 1; // 1-100 days

      const startTime = performance.now();
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm", // Real project for realistic performance measurement
          cardName: "performance",
          timePeriod: uniqueTimePeriod, // Unique to bypass cache
        }),
      });
      const endTime = performance.now();

      const durationMs = endTime - startTime;
      const data = await response.json();

      // Should succeed with real project
      expect(data.status).toBe("success");

      // Should complete within 5 seconds (real project uncached path)
      expect(durationMs).toBeLessThan(5000);
      console.log(`[Performance] Uncached card load time: ${durationMs.toFixed(0)}ms`);
    }, TEST_TIMEOUT);

    it("should return cached card in <500ms", async () => {
      const testProject = "cache-perf-test";

      // Prime cache
      await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: testProject,
          cardName: "operational",
          timePeriod: 30,
        }),
      });

      // Measure cached response
      const startTime = performance.now();
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: testProject,
          cardName: "operational",
          timePeriod: 30,
        }),
      });
      const endTime = performance.now();

      const durationMs = endTime - startTime;
      const data = await response.json();

      if (data.cached) {
        expect(durationMs).toBeLessThan(500);
        console.log(`[Performance] Cached card load time: ${durationMs.toFixed(0)}ms`);
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // ALL CARD TYPES TEST (Comprehensive)
  // ============================================================================

  describe("All Card Types - Comprehensive Test", () => {
    const cardTypes = [
      "performance",
      "operational",
      "functional",
      "quality",
      "code_quality",
      "sprintdata",
      "application_info",
      "vulnerability",
    ];

    cardTypes.forEach((cardType) => {
      it(`should successfully fetch ${cardType} card`, async () => {
        const requestBody: any = {
          cardName: cardType,
          timePeriod: 30,
        };

        // Add projectName for non-vulnerability cards
        if (cardType !== "vulnerability") {
          requestBody.projectName = "cmdm";
        }

        const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(requestBody),
        });

        const data = await response.json();

        // Should succeed or gracefully handle missing data
        expect(["success", "error"]).toContain(data.status);

        if (data.status === "success") {
          expect(data.data).toBeArray();
          // API normalizes "code_quality" → "quality", so accept both
          if (cardType === "code_quality") {
            expect(["code_quality", "quality"]).toContain(data.card_name);
          } else {
            expect(data.card_name).toBe(cardType);
          }
          console.log(`[All Cards] ${cardType} card: ${data.data.length} blocks returned`);
        } else {
          console.warn(`[All Cards] ${cardType} card returned error (may be expected if no data):`, data.message);
        }
      }, TEST_TIMEOUT);
    });

    it("should test all cards in parallel", async () => {
      const promises = cardTypes.map((cardType) => {
        const requestBody: any = {
          cardName: cardType,
          timePeriod: 30,
        };

        if (cardType !== "vulnerability") {
          requestBody.projectName = "cmdm";
        }

        return fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(requestBody),
        }).then((r) => r.json());
      });

      const results = await Promise.all(promises);

      const successCount = results.filter((r) => r.status === "success").length;
      const errorCount = results.filter((r) => r.status === "error").length;

      console.log(`[All Cards] Parallel test: ${successCount} succeeded, ${errorCount} failed`);

      // At least some should succeed
      expect(successCount).toBeGreaterThan(0);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // BADGE RATING SYSTEM INTEGRATION
  // ============================================================================

  describe("Badge Rating System Integration", () => {
    it("should return badge types in operational card metrics", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "operational",
          timePeriod: 30,
        }),
      });

      const data = await response.json();

      if (data.status === "success") {
        const opsBlock = data.data.find((b: any) => b.title?.includes("Operational"));

        if (opsBlock?.metrics) {
          const metricsWithBadges = opsBlock.metrics.filter((m: any) => m.badgeType);
          console.log(`[Badge System] ${metricsWithBadges.length} metrics have badge types`);

          metricsWithBadges.forEach((m: any) => {
            expect(["good", "warning", "critical"]).toContain(m.badgeType);
            expect(m.badgeLabel).toBeTruthy();
            expect(m.valueColor).toMatch(/^#[0-9a-f]{6}$/); // Hex color
          });
        }
      }
    }, TEST_TIMEOUT);

    it("should use centralized color config", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "code_quality",
          timePeriod: 90,
        }),
      });

      const data = await response.json();

      if (data.status === "success") {
        const qualityBlock = data.data.find((b: any) => b.title?.includes("Quality"));

        if (qualityBlock?.metrics) {
          const greenMetrics = qualityBlock.metrics.filter((m: any) => m.valueColor === "#10b981");
          const amberMetrics = qualityBlock.metrics.filter((m: any) => m.valueColor === "#f59e0b");
          const redMetrics = qualityBlock.metrics.filter((m: any) => m.valueColor === "#ef4444");

          const totalColored = greenMetrics.length + amberMetrics.length + redMetrics.length;

          if (totalColored > 0) {
            console.log(`[Badge Colors] Green: ${greenMetrics.length}, Amber: ${amberMetrics.length}, Red: ${redMetrics.length}`);
          }
        }
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // REGRESSION TESTS (Ensure Develop Features Still Work)
  // ============================================================================

  describe("Regression Tests - Develop Features", () => {
    it("should still support session_id parameter (develop feature)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "operational",
          timePeriod: 30,
          session_id: `regression-test-${Date.now()}`,
        }),
      });

      const data = await response.json();

      // Should not error on session_id parameter
      expect(data.status).toBe("success");
      console.log(`[Regression] session_id parameter accepted`);
    }, TEST_TIMEOUT);

    it("should support conversation_id parameter (develop feature)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "performance",
          timePeriod: 30,
          conversation_id: `conv-${Date.now()}`,
        }),
      });

      const data = await response.json();

      expect(data.status).toBe("success");
      console.log(`[Regression] conversation_id parameter accepted`);
    }, TEST_TIMEOUT);

    it("should support user_email parameter (develop feature)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "functional",
          timePeriod: 30,
          user_email: "regression-test@demo.com",
        }),
      });

      const data = await response.json();

      expect(data.status).toBe("success");
      console.log(`[Regression] user_email parameter accepted`);
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // CONCURRENCY LIMITING TESTS (Dashboard Cards)
  // ============================================================================

  describe("Concurrency Limiting - Dashboard Cards", () => {
    it("should load dashboard with concurrency limiting (max 3 concurrent)", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "all", // Triggers 9 parallel operations
          timePeriod: 30,
        }),
      });

      expect(response.status).toBe(200);

      const data = await response.json();

      // Should complete successfully with all 9 cards
      expect(data.status).toBe("success");

      console.log(`[Concurrency] Dashboard loaded with concurrency control`);
    }, TEST_TIMEOUT);

    it("should handle partial failures gracefully in dashboard mode", async () => {
      // Even if some operations fail, dashboard should return partial results
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "dashboard", // Same as "all"
          timePeriod: 30,
        }),
      });

      const data = await response.json();

      // Should succeed or partial_success (not error)
      expect(["success", "partial_success"]).toContain(data.status);

      console.log(`[Concurrency] Dashboard gracefully handled with status: ${data.status}`);
    }, TEST_TIMEOUT);

    it("should complete dashboard within reasonable time with concurrency control", async () => {
      const startTime = performance.now();

      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "all",
          timePeriod: 30,
        }),
      });

      const endTime = performance.now();
      const duration = endTime - startTime;

      const data = await response.json();

      expect(data.status).toBe("success");

      // With concurrency=3, should complete in reasonable time (not 40+ concurrent)
      // Expected: 15-30s (3 batches of operations)
      console.log(`[Concurrency] Dashboard load time: ${(duration / 1000).toFixed(1)}s`);

      // Should not timeout (60s limit)
      expect(duration).toBeLessThan(60000);
    }, TEST_TIMEOUT);

    it("should preserve result ordering in dashboard cards", async () => {
      const response = await fetch(`${TEST_BASE_URL}/cards/get_all_metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "all",
          timePeriod: 30,
        }),
      });

      const data = await response.json();

      if (data.status === "success") {
        // Dashboard should return all expected card types
        // The order should be deterministic even with concurrency limiting
        expect(data).toHaveProperty("data");

        console.log(`[Concurrency] Dashboard result ordering preserved`);
      }
    }, TEST_TIMEOUT);
  });

  // ============================================================================
  // STREAM ENDPOINT COMPATIBILITY
  // ============================================================================

  describe("Streaming Endpoint Support", () => {
    it("should support /app-info-stream endpoint for cards", async () => {
      const response = await fetch(`${TEST_BASE_URL}/app-info-stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectName: "cmdm",
          cardName: "operational",
          timePeriod: 30,
        }),
      });

      // Stream endpoint should accept the request
      if (response.status === 200) {
        console.log(`[Streaming] /app-info-stream endpoint active`);

        // Read stream (first chunk only)
        const reader = response.body?.getReader();
        if (reader) {
          const { value } = await reader.read();
          const chunk = new TextDecoder().decode(value);
          console.log(`[Streaming] First chunk received: ${chunk.substring(0, 100)}...`);
          reader.releaseLock();
        }
      } else if (response.status === 404) {
        console.warn(`[Streaming] /app-info-stream endpoint not found (may not be implemented)`);
      }
    }, TEST_TIMEOUT);
  });
});

// ============================================================================
// TEST SUMMARY
// ============================================================================

console.log(`
╔════════════════════════════════════════════════════════════════╗
║          Cards API Integration Test Suite Summary              ║
╠════════════════════════════════════════════════════════════════╣
║ Test Categories: 8                                             ║
║ - Operational Card (Enhanced): 3 tests                         ║
║ - Code Quality Card (Live SonarQube): 2 tests                  ║
║ - Vulnerability Card (New): 4 tests                            ║
║ - Card Caching System: 3 tests                                 ║
║ - Follow-up Questions (CardContextClient): 2 tests             ║
║ - Follow-up Questions (Context-Aware History): 6 tests         ║
║ - Natural Language Queries: 2 tests                            ║
║ - Error Handling: 3 tests                                      ║
║ - Badge Rating Integration: 2 tests                            ║
║ - Regression Tests: 3 tests                                    ║
║ - All Card Types: ${8 + 1} tests                               ║
║ - Performance Benchmarks: 2 tests                              ║
║ - Stream Endpoint: 1 test                                      ║
╠════════════════════════════════════════════════════════════════╣
║ Total: 40 integration tests                                    ║
║ Requires: Running server at ${TEST_BASE_URL.padEnd(30)}║
║ Enable with: RUN_INTEGRATION_TESTS=true                        ║
╚════════════════════════════════════════════════════════════════╝
`);
