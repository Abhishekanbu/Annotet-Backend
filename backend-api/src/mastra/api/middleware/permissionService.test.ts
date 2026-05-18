/**
 * Quick test script for permissionService internal functions.
 * Run: bun run src/mastra/api/middleware/permissionService.test.ts
 */

import { getPermissionsForRole, canAccessMcpServer, canUseFeature } from "./permissionService";

const role = "SSO_AnnotetPulse_SprintUser";

console.log("\n=== Test 1: getPermissionsForRole ===");
const perms = await getPermissionsForRole(role);
console.log(JSON.stringify(perms, null, 2));

console.log("\n=== Test 2: canAccessMcpServer ===");
console.log(`Can access "vulnerability": ${await canAccessMcpServer(role, "vulnerability")}`);
console.log(`Can access "sprintdata":    ${await canAccessMcpServer(role, "sprintdata")}`);

console.log("\n=== Test 3: canUseFeature ===");
console.log(`Can use "what_if_modeling":  ${await canUseFeature(role, "team_comparison")}`);
console.log(`Can use "sprint_score_calculator": ${await canUseFeature(role, "sprint_score_calculator")}`);
