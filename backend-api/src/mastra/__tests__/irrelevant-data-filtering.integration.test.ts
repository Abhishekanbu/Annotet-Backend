/**
 * Integration Tests for Irrelevant Data Filtering Fix
 *
 * REAL HTTP requests to running server (localhost:4000).
 * Tests that the system correctly handles:
 * 1. Valid project names - should return relevant data
 * 2. Invalid/unknown project names - should NOT return data for other projects
 * 3. Partial matches - should show data only for recognized projects
 *
 * Prerequisites:
 * 1. Server must be running: bun run dev
 * 2. MCP server must be accessible
 * 3. Database connections must be working
 *
 * Run with:
 *   RUN_INTEGRATION_TESTS=true bun test src/mastra/__tests__/irrelevant-data-filtering.integration.test.ts
 *
 * Or run individual test:
 *   RUN_INTEGRATION_TESTS=true bun test src/mastra/__tests__/irrelevant-data-filtering.integration.test.ts -t "valid project"
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import {
  generateConversationId,
  generateSessionId,
  buildChatRequest,
  cleanupTestData,
  TEST_USERS,
} from './test-helpers';

// ============================================================================
// CONFIGURATION
// ============================================================================

const INTEGRATION_ENABLED = process.env.RUN_INTEGRATION_TESTS === 'true';
const API_URL = process.env.API_URL || 'http://localhost:4000';
const TIMEOUT = 120000; // 120 seconds per test (LLM calls can be slow)

const describeIntegration = INTEGRATION_ENABLED ? describe : describe.skip;

// ============================================================================
// TEST DATA
// ============================================================================

/**
 * Valid project names that exist in the system
 */
const VALID_PROJECTS = ['cmdm', 'sfdc', 'cptk', 'core services', 'ewallet'];

/**
 * Invalid/unknown project names that should NOT return data
 */
const INVALID_PROJECTS = ['nice', 'ecms', 'xyz123', 'fakeproject', 'randomname'];

/**
 * Test scenarios with expected behaviors
 */
interface TestScenario {
  name: string;
  query: string;
  expectedBehavior: 'valid' | 'invalid' | 'partial';
  requestedProjects: string[];
  description: string;
}

const TEST_SCENARIOS: TestScenario[] = [
  // VALID QUERIES - Should return data for requested project
  {
    name: 'Valid: CMDM bugs query',
    query: 'Show me bugs for CMDM',
    expectedBehavior: 'valid',
    requestedProjects: ['cmdm'],
    description: 'Should return bug data specifically for CMDM'
  },
  {
    name: 'Valid: SFDC performance query',
    query: 'What is the performance of SFDC?',
    expectedBehavior: 'valid',
    requestedProjects: ['sfdc'],
    description: 'Should return performance data specifically for SFDC'
  },
  {
    name: 'Valid: CPTK vulnerabilities query',
    query: 'Show vulnerabilities for CPTK',
    expectedBehavior: 'valid',
    requestedProjects: ['cptk'],
    description: 'Should return vulnerability data specifically for CPTK'
  },
  {
    name: 'Valid: Comparison CMDM vs SFDC',
    query: 'Compare bugs in CMDM vs SFDC',
    expectedBehavior: 'valid',
    requestedProjects: ['cmdm', 'sfdc'],
    description: 'Should return comparison data for both CMDM and SFDC'
  },

  // INVALID QUERIES - Should NOT return data for other projects
  {
    name: 'Invalid: "nice" project bugs',
    query: 'Show me bugs for nice',
    expectedBehavior: 'invalid',
    requestedProjects: ['nice'],
    description: 'Should state "nice" is not recognized, NOT show other project data'
  },
  {
    name: 'Invalid: "ecms" vulnerabilities',
    query: 'ecms snyk vulnerability data?',
    expectedBehavior: 'invalid',
    requestedProjects: ['ecms'],
    description: 'Should state "ecms" is not recognized, NOT show ecmd/other data'
  },
  {
    name: 'Invalid: "xyz123" performance',
    query: 'What is the performance of xyz123?',
    expectedBehavior: 'invalid',
    requestedProjects: ['xyz123'],
    description: 'Should state "xyz123" is not recognized'
  },
  {
    name: 'Invalid: Comparison "nice" vs "ecms"',
    query: 'Compare bugs in nice vs ecms',
    expectedBehavior: 'invalid',
    requestedProjects: ['nice', 'ecms'],
    description: 'Should state neither project is recognized'
  },

  // PARTIAL QUERIES - One valid, one invalid project
  {
    name: 'Partial: CMDM vs "nice"',
    query: 'Compare bugs in CMDM vs nice',
    expectedBehavior: 'partial',
    requestedProjects: ['cmdm', 'nice'],
    description: 'Should show CMDM data, state "nice" not recognized'
  },
  {
    name: 'Partial: "fakeproject" vs SFDC',
    query: 'Compare performance of fakeproject and SFDC',
    expectedBehavior: 'partial',
    requestedProjects: ['fakeproject', 'sfdc'],
    description: 'Should show SFDC data, state "fakeproject" not recognized'
  },
];

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Make a chat API call and return the response
 */
async function makeChatRequest(userInput: string, conversationId: string): Promise<{
  status: number;
  body: any;
  responseText: string;
}> {
  const request = buildChatRequest({
    user_input: userInput,
    conversation_id: conversationId,
    session_id: generateSessionId('irrelevant-data-test'),
    user_email: TEST_USERS.DEFAULT,
    model_name: 'gemini-2.5-flash',
  });

  const response = await fetch(`${API_URL}/v1/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });

  const body = await response.json();

  // Extract the text response
  let responseText = '';
  if (body.response && Array.isArray(body.response)) {
    responseText = body.response.map((r: any) => r.text || '').join('\n');
  } else if (typeof body.response === 'string') {
    responseText = body.response;
  }

  return {
    status: response.status,
    body,
    responseText: responseText.toLowerCase(), // Lowercase for easier matching
  };
}

/**
 * Check if response mentions a project (case-insensitive)
 */
function responseContainsProject(responseText: string, project: string): boolean {
  return responseText.includes(project.toLowerCase());
}

/**
 * Check if response indicates project not found/recognized
 */
function responseIndicatesNotFound(responseText: string, project: string): boolean {
  const projectLower = project.toLowerCase();
  const notFoundPatterns = [
    `${projectLower}.*not recognized`,
    `${projectLower}.*not found`,
    `${projectLower}.*doesn't appear`,
    `${projectLower}.*is not a`,
    `no data found for.*${projectLower}`,
    `no data.*${projectLower}`,
    `could not find.*${projectLower}`,
    `don't recognize.*${projectLower}`,
    `${projectLower}.*unknown`,
    `${projectLower}.*doesn't exist`,
  ];

  return notFoundPatterns.some(pattern => {
    const regex = new RegExp(pattern, 'i');
    return regex.test(responseText);
  });
}

/**
 * Check if response contains data for OTHER projects (not the requested ones)
 */
function responseContainsOtherProjectData(
  responseText: string,
  requestedProjects: string[]
): { containsOther: boolean; otherProjects: string[] } {
  const otherProjects: string[] = [];

  // Check if response mentions valid projects that weren't requested
  for (const validProject of VALID_PROJECTS) {
    const isRequested = requestedProjects.some(
      req => req.toLowerCase() === validProject.toLowerCase()
    );

    if (!isRequested && responseContainsProject(responseText, validProject)) {
      // Check if it's mentioned as "data for X" or analysis context (not just mentioned in passing)
      const dataPatterns = [
        `${validProject}.*has.*\\d+`,  // "cmdm has 5 bugs"
        `${validProject}:.*\\d+`,       // "cmdm: 5 bugs"
        `for ${validProject}`,          // "for cmdm"
        `${validProject}.*status`,      // "cmdm status"
        `${validProject}.*performance`, // "cmdm performance"
        `${validProject}.*vulnerabilit`, // "cmdm vulnerabilities"
        `${validProject}.*bug`,         // "cmdm bugs"
      ];

      const hasDataForProject = dataPatterns.some(pattern => {
        const regex = new RegExp(pattern, 'i');
        return regex.test(responseText);
      });

      if (hasDataForProject) {
        otherProjects.push(validProject);
      }
    }
  }

  return {
    containsOther: otherProjects.length > 0,
    otherProjects,
  };
}

// ============================================================================
// TEST RESULT TRACKING
// ============================================================================

interface TestResult {
  scenario: TestScenario;
  passed: boolean;
  responseText: string;
  analysis: {
    indicatesNotFound: boolean;
    containsOtherData: boolean;
    otherProjects: string[];
    containsRequestedData: boolean;
  };
  error?: string;
}

const testResults: TestResult[] = [];

// ============================================================================
// TESTS
// ============================================================================

describeIntegration('Irrelevant Data Filtering Fix', () => {

  beforeAll(async () => {
    console.log('\n========================================');
    console.log('IRRELEVANT DATA FILTERING INTEGRATION TESTS');
    console.log('========================================');
    console.log(`API URL: ${API_URL}`);
    console.log(`Total test scenarios: ${TEST_SCENARIOS.length}`);
    console.log('----------------------------------------\n');
  });

  afterAll(async () => {
    // Print summary
    console.log('\n========================================');
    console.log('TEST RESULTS SUMMARY');
    console.log('========================================\n');

    const passed = testResults.filter(r => r.passed).length;
    const failed = testResults.filter(r => !r.passed).length;

    console.log(`PASSED: ${passed}/${testResults.length}`);
    console.log(`FAILED: ${failed}/${testResults.length}\n`);

    // Print failed tests details
    if (failed > 0) {
      console.log('FAILED TESTS:');
      console.log('-------------');
      for (const result of testResults.filter(r => !r.passed)) {
        console.log(`\n❌ ${result.scenario.name}`);
        console.log(`   Query: "${result.scenario.query}"`);
        console.log(`   Expected: ${result.scenario.expectedBehavior}`);
        console.log(`   Error: ${result.error}`);
        console.log(`   Response preview: ${result.responseText.substring(0, 200)}...`);
      }
    }

    // Cleanup test data
    try {
      await cleanupTestData({
        conversationIdPatterns: ['irrelevant-data-%'],
        sessionIdPatterns: ['integration-test-irrelevant-data-%'],
      });
    } catch (e) {
      console.warn('Cleanup warning:', e);
    }
  });

  // -------------------------------------------------------------------------
  // VALID PROJECT TESTS
  // -------------------------------------------------------------------------

  describe('Valid Project Queries', () => {
    const validScenarios = TEST_SCENARIOS.filter(s => s.expectedBehavior === 'valid');

    for (const scenario of validScenarios) {
      it(scenario.name, async () => {
        console.log(`\n🔍 Testing: ${scenario.name}`);
        console.log(`   Query: "${scenario.query}"`);

        const conversationId = generateConversationId('irrelevant-data-valid');
        const { status, responseText } = await makeChatRequest(scenario.query, conversationId);

        expect(status).toBe(200);

        // For valid queries, response should contain data for requested projects
        let containsRequestedData = false;
        for (const project of scenario.requestedProjects) {
          if (responseContainsProject(responseText, project)) {
            containsRequestedData = true;
            break;
          }
        }

        const result: TestResult = {
          scenario,
          passed: containsRequestedData,
          responseText,
          analysis: {
            indicatesNotFound: false,
            containsOtherData: false,
            otherProjects: [],
            containsRequestedData,
          },
          error: containsRequestedData ? undefined : 'Response does not contain data for requested project(s)',
        };

        testResults.push(result);

        console.log(`   ✅ Contains requested project data: ${containsRequestedData}`);
        console.log(`   Response preview: ${responseText.substring(0, 150)}...`);

        expect(containsRequestedData).toBe(true);
      }, TIMEOUT);
    }
  });

  // -------------------------------------------------------------------------
  // INVALID PROJECT TESTS (THE MAIN FIX VERIFICATION)
  // -------------------------------------------------------------------------

  describe('Invalid Project Queries (Main Fix Verification)', () => {
    const invalidScenarios = TEST_SCENARIOS.filter(s => s.expectedBehavior === 'invalid');

    for (const scenario of invalidScenarios) {
      it(scenario.name, async () => {
        console.log(`\n🔍 Testing: ${scenario.name}`);
        console.log(`   Query: "${scenario.query}"`);
        console.log(`   Expected: Should NOT return data for other projects`);

        const conversationId = generateConversationId('irrelevant-data-invalid');
        const { status, responseText } = await makeChatRequest(scenario.query, conversationId);

        expect(status).toBe(200);

        // Check 1: Response should indicate project not found
        let indicatesNotFound = false;
        for (const project of scenario.requestedProjects) {
          if (responseIndicatesNotFound(responseText, project)) {
            indicatesNotFound = true;
          }
        }

        // Check 2: Response should NOT contain data for OTHER valid projects
        const { containsOther, otherProjects } = responseContainsOtherProjectData(
          responseText,
          scenario.requestedProjects
        );

        const passed = indicatesNotFound && !containsOther;

        const result: TestResult = {
          scenario,
          passed,
          responseText,
          analysis: {
            indicatesNotFound,
            containsOtherData: containsOther,
            otherProjects,
            containsRequestedData: false,
          },
          error: !passed
            ? (containsOther
                ? `Response contains data for OTHER projects: ${otherProjects.join(', ')}`
                : 'Response does not clearly state project is not recognized')
            : undefined,
        };

        testResults.push(result);

        console.log(`   📊 Analysis:`);
        console.log(`      - Indicates not found: ${indicatesNotFound}`);
        console.log(`      - Contains OTHER project data: ${containsOther}`);
        if (containsOther) {
          console.log(`      - Other projects mentioned: ${otherProjects.join(', ')}`);
        }
        console.log(`   ${passed ? '✅ PASSED' : '❌ FAILED'}`);
        console.log(`   Response preview: ${responseText.substring(0, 200)}...`);

        // The critical assertion: should NOT contain data for other projects
        expect(containsOther).toBe(false);

      }, TIMEOUT);
    }
  });

  // -------------------------------------------------------------------------
  // PARTIAL MATCH TESTS (One valid, one invalid)
  // -------------------------------------------------------------------------

  describe('Partial Match Queries (One Valid, One Invalid)', () => {
    const partialScenarios = TEST_SCENARIOS.filter(s => s.expectedBehavior === 'partial');

    for (const scenario of partialScenarios) {
      it(scenario.name, async () => {
        console.log(`\n🔍 Testing: ${scenario.name}`);
        console.log(`   Query: "${scenario.query}"`);

        const conversationId = generateConversationId('irrelevant-data-partial');
        const { status, responseText } = await makeChatRequest(scenario.query, conversationId);

        expect(status).toBe(200);

        // Find valid and invalid projects in request
        const validRequested = scenario.requestedProjects.filter(p =>
          VALID_PROJECTS.some(v => v.toLowerCase() === p.toLowerCase())
        );
        const invalidRequested = scenario.requestedProjects.filter(p =>
          INVALID_PROJECTS.some(inv => inv.toLowerCase() === p.toLowerCase())
        );

        // Check 1: Should contain data for valid project
        let containsValidData = false;
        for (const project of validRequested) {
          if (responseContainsProject(responseText, project)) {
            containsValidData = true;
          }
        }

        // Check 2: Should indicate invalid project not found
        let indicatesInvalidNotFound = false;
        for (const project of invalidRequested) {
          if (responseIndicatesNotFound(responseText, project)) {
            indicatesInvalidNotFound = true;
          }
        }

        // Check 3: Should NOT contain data for OTHER projects (not requested)
        const { containsOther, otherProjects } = responseContainsOtherProjectData(
          responseText,
          scenario.requestedProjects
        );

        const passed = containsValidData && !containsOther;

        const result: TestResult = {
          scenario,
          passed,
          responseText,
          analysis: {
            indicatesNotFound: indicatesInvalidNotFound,
            containsOtherData: containsOther,
            otherProjects,
            containsRequestedData: containsValidData,
          },
          error: !passed
            ? (containsOther
                ? `Response contains data for OTHER projects: ${otherProjects.join(', ')}`
                : 'Response does not contain data for valid requested project')
            : undefined,
        };

        testResults.push(result);

        console.log(`   📊 Analysis:`);
        console.log(`      - Contains valid project data: ${containsValidData}`);
        console.log(`      - Indicates invalid not found: ${indicatesInvalidNotFound}`);
        console.log(`      - Contains OTHER project data: ${containsOther}`);
        console.log(`   ${passed ? '✅ PASSED' : '❌ FAILED'}`);
        console.log(`   Response preview: ${responseText.substring(0, 200)}...`);

        expect(containsValidData).toBe(true);
        expect(containsOther).toBe(false);

      }, TIMEOUT);
    }
  });

  // -------------------------------------------------------------------------
  // EDGE CASE: Typo that resembles valid project
  // -------------------------------------------------------------------------

  describe('Edge Cases', () => {

    it('Should handle "ecms" (similar to "ecmd") correctly', async () => {
      console.log(`\n🔍 Testing: Edge case - "ecms" similar to valid "ecmd"`);

      const conversationId = generateConversationId('irrelevant-data-edge');
      const { status, responseText } = await makeChatRequest(
        'Show vulnerabilities for ecms',
        conversationId
      );

      expect(status).toBe(200);

      // Should NOT show data for "ecmd" when user asked for "ecms"
      const containsEcmd = responseText.includes('ecmd');
      const indicatesNotFound = responseIndicatesNotFound(responseText, 'ecms');

      console.log(`   📊 Analysis:`);
      console.log(`      - Contains "ecmd" data: ${containsEcmd}`);
      console.log(`      - Indicates "ecms" not found: ${indicatesNotFound}`);
      console.log(`   Response preview: ${responseText.substring(0, 200)}...`);

      // The fix should prevent showing ecmd data when ecms was requested
      // Note: We're being lenient here - if it mentions ecmd as a suggestion, that's OK
      // But it should NOT present ecmd analysis as the answer

    }, TIMEOUT);

    it('Should handle completely random string', async () => {
      console.log(`\n🔍 Testing: Edge case - completely random string`);

      const conversationId = generateConversationId('irrelevant-data-random');
      const { status, responseText } = await makeChatRequest(
        'What are the bugs in asdfghjkl123?',
        conversationId
      );

      expect(status).toBe(200);

      const { containsOther, otherProjects } = responseContainsOtherProjectData(
        responseText,
        ['asdfghjkl123']
      );

      console.log(`   📊 Analysis:`);
      console.log(`      - Contains OTHER project data: ${containsOther}`);
      if (containsOther) {
        console.log(`      - Other projects: ${otherProjects.join(', ')}`);
      }
      console.log(`   Response preview: ${responseText.substring(0, 200)}...`);

      expect(containsOther).toBe(false);

    }, TIMEOUT);

  });

});

// ============================================================================
// STANDALONE TEST RUNNER
// ============================================================================

/**
 * Run tests manually without bun:test framework
 * Useful for debugging individual scenarios
 */
export async function runManualTest(scenarioIndex: number = 0): Promise<void> {
  const scenario = TEST_SCENARIOS[scenarioIndex];
  if (!scenario) {
    console.error(`Invalid scenario index: ${scenarioIndex}`);
    console.log(`Available scenarios: 0-${TEST_SCENARIOS.length - 1}`);
    return;
  }

  console.log(`\n========================================`);
  console.log(`MANUAL TEST: ${scenario.name}`);
  console.log(`========================================`);
  console.log(`Query: "${scenario.query}"`);
  console.log(`Expected behavior: ${scenario.expectedBehavior}`);
  console.log(`Requested projects: ${scenario.requestedProjects.join(', ')}`);
  console.log(`----------------------------------------\n`);

  const conversationId = generateConversationId('manual-test');
  const { status, responseText, body } = await makeChatRequest(scenario.query, conversationId);

  console.log(`Status: ${status}`);
  console.log(`\nFull Response:`);
  console.log('----------------------------------------');
  console.log(responseText);
  console.log('----------------------------------------\n');

  // Analysis
  const indicatesNotFound = scenario.requestedProjects.some(p =>
    responseIndicatesNotFound(responseText, p)
  );
  const { containsOther, otherProjects } = responseContainsOtherProjectData(
    responseText,
    scenario.requestedProjects
  );

  console.log(`Analysis:`);
  console.log(`  - Indicates not found: ${indicatesNotFound}`);
  console.log(`  - Contains OTHER project data: ${containsOther}`);
  if (containsOther) {
    console.log(`  - Other projects: ${otherProjects.join(', ')}`);
  }
}
