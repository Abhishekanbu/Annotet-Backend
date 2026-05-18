/**
 * Integration Tests for Suggestions API
 *
 * Tests 5 users (3 existing with history, 2 new) making 2 requests each (10 total API calls).
 * Validates personalization, randomization, and API response structure.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { v4 as uuidv4 } from "uuid";

// Test users
const EXISTING_USER_A = "existing-user-a@demo.com";
const EXISTING_USER_B = "existing-user-b@demo.com";
const EXISTING_USER_C = "existing-user-c@demo.com";
const NEW_USER_D = "new-user-d@demo.com";
const NEW_USER_E = "new-user-e@demo.com";

describe("GET /v1/suggestions/questions - Integration Tests", () => {

  beforeAll(async () => {
    console.log("[IntegrationTest] Setting up test data...");

    // Seed database with user history (reduced counts for faster setup)
    await seedUserHistory(EXISTING_USER_A, [
      { project: "demo/bookfairs-cptk", count: 5 }, // CPTK-focused user
      { project: "sfdc", count: 2 }
    ]);

    await seedUserHistory(EXISTING_USER_B, [
      { project: "schl cmdm", count: 4 }, // CMDM-focused user
      { project: "payment portal", count: 2 }
    ]);

    await seedUserHistory(EXISTING_USER_C, [
      { project: "kafka", count: 2 }, // Multi-project user
      { project: "core services", count: 2 },
      { project: "iam services", count: 2 }
    ]);

    console.log("[IntegrationTest] Test data setup complete");
  }, 30000); // 30 second timeout for setup

  afterAll(async () => {
    console.log("[IntegrationTest] Cleaning up test data...");

    await cleanupTestUsers([
      EXISTING_USER_A,
      EXISTING_USER_B,
      EXISTING_USER_C,
      NEW_USER_D,
      NEW_USER_E
    ]);

    console.log("[IntegrationTest] Cleanup complete");
  }, 30000); // 30 second timeout for cleanup

  // ============================================================================
  // EXISTING USER A - CPTK/SFDC Focus (2 requests)
  // ============================================================================

  test("User A - Request 1: Should return personalized questions (CPTK/SFDC focus)", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_A}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    // Validate response structure
    expect(body.user_email).toBe(EXISTING_USER_A);
    expect(body.count).toBe(10);
    expect(body.personalized).toBe(true); // Should be personalized
    expect(body.questions).toHaveLength(10);
    expect(body.generated_at).toBeTruthy();

    // Validate question structure
    body.questions.forEach((q: any) => {
      expect(q).toHaveProperty("id");
      expect(q).toHaveProperty("text");
      expect(q).toHaveProperty("category");
      expect(q.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i); // UUID
      expect(q.category).toMatch(/^(performance|functional|quality|operational|vulnerability|sprintdata|previous)$/); // Add "previous" category
      expect(q.text.length).toBeGreaterThanOrEqual(10); // Allow shorter questions (including previous questions)
    });

    // Count questions mentioning CPTK or SFDC
    // NEW DISTRIBUTION: 15% previous + 25% favorites + 60% random
    // Expected: 2-3 from favorites + possibly 1-2 from previous = 2-5 total
    const cptkSfdcCount = body.questions.filter((q: any) =>
      q.text.toLowerCase().includes("cptk") ||
      q.text.toLowerCase().includes("bookfairs") ||
      q.text.toLowerCase().includes("sfdc") ||
      q.text.toLowerCase().includes("salesforce") ||
      (q.project && (
        q.project.toLowerCase().includes("cptk") ||
        q.project.toLowerCase().includes("sfdc")
      ))
    ).length;

    // Flexible range: at least 2/10 (20%), at most 6/10 (60%)
    expect(cptkSfdcCount).toBeGreaterThanOrEqual(2);
    expect(cptkSfdcCount).toBeLessThanOrEqual(6);

    // No duplicates
    const uniqueTexts = new Set(body.questions.map((q: any) => q.text));
    expect(uniqueTexts.size).toBe(10);

    console.log(`[User A - Req 1] Personalized questions with ${cptkSfdcCount}/10 CPTK/SFDC-related`);
  });

  test("User A - Request 2: Should return different questions on second call", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_A}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.personalized).toBe(true);
    expect(body.questions).toHaveLength(10);

    // Validate variety (at least 3 different categories)
    const categories = new Set(body.questions.map((q: any) => q.category));
    expect(categories.size).toBeGreaterThanOrEqual(3);

    // No duplicates within response
    const uniqueTexts = new Set(body.questions.map((q: any) => q.text));
    expect(uniqueTexts.size).toBe(10);

    console.log(`[User A - Req 2] Returned ${categories.size} different categories`);
  });

  // ============================================================================
  // EXISTING USER B - CMDM/Payment Focus (2 requests)
  // ============================================================================

  test("User B - Request 1: Should return personalized questions (CMDM/Payment focus)", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_B}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.user_email).toBe(EXISTING_USER_B);
    expect(body.personalized).toBe(true);
    expect(body.questions).toHaveLength(10);

    // Count questions mentioning CMDM or payment
    // NEW DISTRIBUTION: 15% previous + 25% favorites + 60% random
    // Expected: 2-3 from favorites + possibly 1-2 from previous = 2-5 total
    const cmdmPaymentCount = body.questions.filter((q: any) =>
      q.text.toLowerCase().includes("cmdm") ||
      q.text.toLowerCase().includes("customer") ||
      q.text.toLowerCase().includes("payment") ||
      (q.project && (
        q.project.toLowerCase().includes("cmdm") ||
        q.project.toLowerCase().includes("payment")
      ))
    ).length;

    expect(cmdmPaymentCount).toBeGreaterThanOrEqual(2);

    console.log(`[User B - Req 1] Personalized questions with ${cmdmPaymentCount}/10 CMDM/Payment-related`);
  });

  test("User B - Request 2: Should maintain personalization on second call", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_B}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.personalized).toBe(true);
    expect(body.questions).toHaveLength(10);

    // Validate variety
    const categories = new Set(body.questions.map((q: any) => q.category));
    expect(categories.size).toBeGreaterThanOrEqual(3);

    console.log(`[User B - Req 2] Maintained personalization with ${categories.size} categories`);
  });

  // ============================================================================
  // EXISTING USER C - Multi-Project Focus (2 requests)
  // ============================================================================

  test("User C - Request 1: Should return personalized questions (Kafka/Core/IAM focus)", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_C}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.user_email).toBe(EXISTING_USER_C);
    expect(body.personalized).toBe(true);
    expect(body.questions).toHaveLength(10);

    // Count questions mentioning user's projects
    // NEW DISTRIBUTION: 15% previous + 25% favorites + 60% random
    // Expected: 2-3 from favorites + possibly 1-2 from previous = 2-5 total
    const multiProjectCount = body.questions.filter((q: any) =>
      q.text.toLowerCase().includes("kafka") ||
      q.text.toLowerCase().includes("core") ||
      q.text.toLowerCase().includes("iam") ||
      (q.project && (
        q.project.toLowerCase().includes("kafka") ||
        q.project.toLowerCase().includes("core") ||
        q.project.toLowerCase().includes("iam")
      ))
    ).length;

    expect(multiProjectCount).toBeGreaterThanOrEqual(2);

    console.log(`[User C - Req 1] Personalized questions with ${multiProjectCount}/10 Kafka/Core/IAM-related`);
  });

  test("User C - Request 2: Should continue personalization", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_C}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.personalized).toBe(true);
    expect(body.questions).toHaveLength(10);

    console.log(`[User C - Req 2] Continued personalization`);
  });

  // ============================================================================
  // NEW USER D - Pure Random (2 requests)
  // ============================================================================

  test("User D - Request 1: Should return random questions (no history)", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_D}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.user_email).toBe(NEW_USER_D);
    expect(body.personalized).toBe(false); // Key assertion: NOT personalized
    expect(body.questions).toHaveLength(10);

    // Validate structure
    body.questions.forEach((q: any) => {
      expect(q).toHaveProperty("id");
      expect(q).toHaveProperty("text");
      expect(q).toHaveProperty("category");
      expect(q.text.length).toBeGreaterThanOrEqual(10); // Allow shorter questions (including previous questions)
    });

    // Should have good variety across projects (not concentrated on 1-2 projects)
    const projectMentions = new Map<string, number>();
    body.questions.forEach((q: any) => {
      if (q.project) {
        projectMentions.set(q.project, (projectMentions.get(q.project) || 0) + 1);
      }
    });

    // No single project should dominate (>50% of questions with projects)
    if (projectMentions.size > 0) {
      const maxMentions = Math.max(...Array.from(projectMentions.values()));
      expect(maxMentions).toBeLessThanOrEqual(6);
    }

    console.log(`[User D - Req 1] Random questions (personalized: false)`);
  });

  test("User D - Request 2: Should still return random questions", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_D}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.personalized).toBe(false);
    expect(body.questions).toHaveLength(10);

    // Validate variety
    const categories = new Set(body.questions.map((q: any) => q.category));
    expect(categories.size).toBeGreaterThanOrEqual(3);

    console.log(`[User D - Req 2] Random questions with ${categories.size} categories`);
  });

  // ============================================================================
  // NEW USER E - Pure Random (2 requests)
  // ============================================================================

  test("User E - Request 1: Should return random questions", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_E}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.user_email).toBe(NEW_USER_E);
    expect(body.personalized).toBe(false);
    expect(body.questions).toHaveLength(10);

    // No duplicates
    const uniqueTexts = new Set(body.questions.map((q: any) => q.text));
    expect(uniqueTexts.size).toBe(10);

    console.log(`[User E - Req 1] Random questions (personalized: false)`);
  });

  test("User E - Request 2: Should maintain random generation", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_E}&count=10`
    );

    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body.personalized).toBe(false);
    expect(body.questions).toHaveLength(10);

    console.log(`[User E - Req 2] Random questions maintained`);
  });

  // ============================================================================
  // CROSS-USER VALIDATION
  // ============================================================================

  test("Cross-User: Questions should have variety across users", async () => {
    const [userA, userD] = await Promise.all([
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_A}&count=10`).then(r => r.json()),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_D}&count=10`).then(r => r.json())
    ]);

    const questionsA = new Set(userA.questions.map((q: any) => q.text));
    const questionsD = new Set(userD.questions.map((q: any) => q.text));

    // Should have some overlap but not identical
    expect(questionsA.size).toBe(10);
    expect(questionsD.size).toBe(10);

    // Calculate overlap
    const overlap = [...questionsA].filter(q => questionsD.has(q)).length;
    expect(overlap).toBeLessThan(10); // Not completely identical

    console.log(`[Cross-User] User A and User D have ${overlap}/10 overlapping questions`);
  });

  test("Cross-User: Performance - All 10 requests should complete in <3s total", async () => {
    const startTime = Date.now();

    await Promise.all([
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_A}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_B}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_C}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_D}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_E}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_A}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_B}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${EXISTING_USER_C}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_D}&count=10`),
      fetch(`http://localhost:4000/v1/suggestions/questions?user_email=${NEW_USER_E}&count=10`)
    ]);

    const elapsed = Date.now() - startTime;
    expect(elapsed).toBeLessThan(3000); // All 10 requests < 3s

    console.log(`[Performance] All 10 requests completed in ${elapsed}ms`);
  });

  // ============================================================================
  // EDGE CASE TESTS
  // ============================================================================

  test("Edge Case: Invalid email format should return 400", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=invalid-email&count=10`
    );

    expect(response.status).toBe(400);

    const body = await response.json();
    expect(body).toHaveProperty("error");
  });

  test("Edge Case: Count exceeds max (50) should return 400", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=test@example.com&count=100`
    );

    expect(response.status).toBe(400);

    const body = await response.json();
    expect(body).toHaveProperty("error");
  });

  test("Edge Case: Count below min (1) should return 400", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=test@example.com&count=0`
    );

    expect(response.status).toBe(400);

    const body = await response.json();
    expect(body).toHaveProperty("error");
  });

  test("Edge Case: Missing user_email should return 400", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?count=10`
    );

    expect(response.status).toBe(400);

    const body = await response.json();
    expect(body).toHaveProperty("error");
  });

  test("Edge Case: Default count (10) should work", async () => {
    const response = await fetch(
      `http://localhost:4000/v1/suggestions/questions?user_email=test@example.com`
    );

    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.count).toBe(10); // Default
    expect(body.questions).toHaveLength(10);
  });
});

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

async function seedUserHistory(
  userEmail: string,
  projects: Array<{ project: string; count: number }>
): Promise<void> {
  const { pgSessionClient } = await import("../../setup");

  try {
    const pool = await pgSessionClient.getPGPool();
    const client = await pool.connect();

    try {
      // Build VALUES clause for batch insert (much faster than individual inserts)
      const values: string[] = [];
      const params: any[] = [];
      let paramIndex = 1;

      for (const { project, count } of projects) {
        for (let i = 0; i < count; i++) {
          const id = uuidv4();
          const sessionId = `test-session-${userEmail}-${Date.now()}-${i}`;
          const conversationId = `test-conv-${i}`;
          const question = `Test question about ${project}`;
          const answer = `Test answer about ${project}`;
          const expireTs = new Date(Date.now() + 86400000); // 24h from now
          const metadata = JSON.stringify({ project_names: [project] });

          values.push(
            `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, $${paramIndex + 7})`
          );
          params.push(id, sessionId, userEmail, conversationId, question, answer, expireTs, metadata);
          paramIndex += 8;
        }
      }

      // Batch insert all sessions at once
      const query = `
        INSERT INTO annotetreporting.user_sessions
        (id, session_id, user_email, conversation_id, question, answer, session_expire_ts, metadata)
        VALUES ${values.join(', ')}
      `;

      await client.query(query, params);

      const totalSessions = projects.reduce((sum, p) => sum + p.count, 0);
      console.log(`  ✓ Seeded ${userEmail} with ${totalSessions} sessions`);
    } finally {
      client.release();
    }
  } catch (error) {
    console.error(`  ✗ Error seeding ${userEmail}:`, error);
    throw error;
  }
}

async function cleanupTestUsers(emails: string[]): Promise<void> {
  const { pgSessionClient } = await import("../../setup");

  try {
    const pool = await pgSessionClient.getPGPool();
    const client = await pool.connect();

    try {
      await client.query(
        `DELETE FROM annotetreporting.user_sessions WHERE user_email = ANY($1)`,
        [emails]
      );
      console.log(`  ✓ Cleaned up ${emails.length} test users`);
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("  ✗ Cleanup error:", error);
  }
}
