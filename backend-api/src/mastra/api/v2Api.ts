/**
 * V2 API - SSE Streaming Endpoint
 *
 * This file defines the /v2/chat/stream endpoint that uses Server-Sent Events (SSE) format.
 * It's mounted at /v2 in index.ts, making the endpoint available at /v2/chat/stream.
 *
 * The business logic is identical to /v1/chat/stream, only the streaming format differs.
 */

import { Hono } from "hono";
import { validator as zValidator, resolver, describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import { AnswerResponseSchema, ChatRequestSchema } from "./apiSchema.ts";
import { UserQuesHandlerStreaming } from "./handler.ts";
import type { FeedbackHistoryItem } from "./handler.ts";
import { mastraMCPClient, milvusCache } from "../setup.ts";
import { streamSSE } from "hono/streaming";
import { RuntimeContext } from "@mastra/core/runtime-context";
import { AgentRuntimeContextSchema } from "./apiSchema.ts";
import {
  checkCache,
  getPostgresCacheData,
  addQuestionAnswerToMilvusNPGDB,
  getMsgHist,
  getAllowedToolsList,
  hasAllToolsSucceeded,  // FIX: Prevent caching of tool errors
} from "./handler.ts";
import { LatencyTracker } from "../latency";
import { sseAdapter } from "./agentsApi.ts"; // Import SSE adapter
import { parseStructuredAnswer } from '../utils/structuredAnswerParser';
// ✅ REMOVED: import { removeMarkdownTables } from "../utils/markdown-filter"; - LLM generates context-aware tables
import { getCardContextClient } from "../databases/CardContextClient";
import { MAX_CONTEXT_ITEMS, MAX_CHAT_HISTORY_TURNS } from "../types/cardContext";
import { getClassificationHint, ClassificationHint, getGreetingResponse, getCapabilityResponse, getDashboardResponse } from "../utils/preClassifier";
import { extractProjectNamesFromText } from "../utils/semantic-similarity";
import { applyTokenBudget, MAX_FEEDBACK_TOKENS } from "../utils/tokenBudget";
import { createRequestLogger } from "../middleware/requestLogger";
// REMOVED: extractIntentWithLLM - replaced with keyword gate (no LLM needed for sprint/team detection)
import { FEEDBACK_CONFIG } from "../config/feedback.config";
import { v4 as uuidv4 } from "uuid";
import { getTeamComparisonService } from "../services/TeamComparisonService";
import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import { getCoordinatedConversationId } from "../databases/ConversationCoordinator";
import { extractJWTUser } from "./middleware/jwtAuth";
import { applyJWTOverride } from "./middleware/jwtHelpers";
import { resolvePermissions, checkPermission, getFilteredGreetingResponse,
  getFilteredCapabilityResponse } from "./middleware/permissionGate";
type AgentRuntimeContextType = z.infer<typeof AgentRuntimeContextSchema>;

// Cache timeout - reduced from 30s to 5s for fast fail
// If cache takes >5s, something is wrong and we proceed to workflow
const CACHE_TIMEOUT_MS = 10000; // 10 seconds

const v2Api = new Hono();

// ============================================================================
// /v2/chat/stream - SSE FORMAT
// ============================================================================
v2Api.post(

  "/chat/stream",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Chat"],
    summary: "Chat endpoint (Streaming - SSE format)",
    description: `
**Streaming endpoint using Server-Sent Events (SSE) for native browser EventSource compatibility.**

## Format
Returns **SSE** (Server-Sent Events) stream with named events. Native browser support via \`EventSource\` API.

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- Native browser EventSource compatibility (no manual parsing)
- Progressive content delivery (TTFB <1s)
- Semantic caching (40-160x faster on cache hits)
- Cross-session feedback learning
- Multi-tool orchestration
- Automatic reconnection (browser handles)

## Authentication
- **JWT_ENABLED=false** (default): Uses request body \`user_email\` and \`session_id\`
- **JWT_ENABLED=true**: JWT \`sub\` and \`jti\` claims override body values
- **Authorization Header**: \`Bearer <jwt-token>\` (when JWT enabled)

## SSE Events

### event: progress
Progress/status updates during processing.
\`\`\`
event: progress
data: {"type":"progress","data":"Understanding your question..."}
\`\`\`

### event: message
Answer text, table data, or chart data.
\`\`\`
event: message
data: {"type":"answer","data":"CMDM is performing well..."}

event: message
data: {"type":"table","data":{"format":"table","headers":[...],"rows":[...]}}

event: message
data: {"type":"chart","data":{"format":"chart","chartType":"bar","data":[...]}}
\`\`\`

### event: end
Stream completion with message ID.
\`\`\`
event: end
data: {"type":"end","data":"Stream ended","chat_id":"message-uuid"}
\`\`\`

### event: error
Error during processing (stops stream).
\`\`\`
event: error
data: {"type":"error","data":"Error message","status":400}
\`\`\`

## Client Implementation (EventSource)
\`\`\`javascript
// Note: EventSource doesn't support POST or headers
// Use fetch with SSE parsing instead

const response = await fetch('/v2/chat/stream', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer <jwt-token>' // Optional
  },
  body: JSON.stringify({ user_input: 'What are critical bugs in CMDM?', ... })
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
  const { done, value } = await reader.read();
  if (done) break;

  buffer += decoder.decode(value, { stream: true });
  const events = buffer.split('\\n\\n');
  buffer = events.pop(); // Keep incomplete event in buffer

  for (const event of events) {
    const lines = event.split('\\n');
    const eventType = lines.find(l => l.startsWith('event:'))?.substring(6).trim();
    const data = lines.find(l => l.startsWith('data:'))?.substring(5).trim();

    if (eventType && data) {
      const parsed = JSON.parse(data);
      console.log(eventType, parsed);

      if (eventType === 'end' || eventType === 'error') break;
    }
  }
}
\`\`\`

## Performance
- **TTFB**: <1s (Time to First Byte)
- **Cache hit**: <100ms total time
- **Cache miss**: 4-8s total time
- **Timeout**: 2 minutes

## Content-Type
\`text/event-stream\`

## Comparison with /v1/chat/stream
| Feature | /v1/chat/stream (NDJSON) | /v2/chat/stream (SSE) |
|---------|--------------------------|----------------------|
| Format | NDJSON | SSE |
| Browser Support | Manual parsing | Native EventSource |
| Overhead | ~1 byte/msg | ~25 bytes/msg |
| Reconnection | Manual | Automatic |
| Event Types | JSON \`type\` field | Named SSE events |
    `,
    responses: {
      200: {
        description: "SSE stream with named events (progress, message, end, error)",
        content: {
          "text/event-stream": {
            schema: {
              type: "string",
              description: "Server-Sent Events stream with named events",
              example: `event: progress\ndata: {"type":"progress","data":"Understanding..."}\n\nevent: message\ndata: {"type":"answer","data":"CMDM is performing..."}\n\nevent: end\ndata: {"type":"end","chat_id":"..."}\n\n`
            },
          },
        },
      },
      400: {
        description: "Bad request (missing required fields or validation error)",
        content: {
          "text/event-stream": {
            schema: {
              type: "string",
              example: `event: error\ndata: {"type":"error","data":"user_email is required","status":400}\n\n`
            },
          },
        },
      },
    },
  }),
  zValidator("json", ChatRequestSchema),
  async (ctx) => {
    // Extract request body data
    const bodyData = (await ctx.req.valid("json")) as z.infer<typeof ChatRequestSchema>;

    // Extract parameters from body
    const user_input = bodyData.user_input;
    const model_name = bodyData.model_name;
    const conversation_id = bodyData.conversation_id;
    const user_role = bodyData.user_role;
    const mode = bodyData.mode ?? "default";

    // ✅ REFACTORED: Use shared JWT override helper (ISSUE-001)
    const jwtResult = applyJWTOverride(ctx, bodyData, "/v2/chat/stream");
    if (!jwtResult) {
      return streamSSE(ctx, async (stream) => {
        ctx.header('Content-Type', 'text/event-stream');
        ctx.header('Cache-Control', 'no-cache');
        ctx.header('Connection', 'keep-alive');
        await stream.writeSSE({
          event: "error",
          data: JSON.stringify({
            type: "error",
            data: "user_email is required (provide in request body or JWT)",
            status: 400
          })
        });
      });
    }

    const user_email = jwtResult.user_email;
    const validated_session_id = jwtResult.session_id;

    // Streaming endpoints ALWAYS send tables/charts (no include_tool_data flag needed)
    // Generate unique message ID for this request (used for feedback linking)
    const messageId = uuidv4();

    // ═══════════════════════════════════════════════════════════════════════════
    // CONVERSATION THREADING:
    // Use ConversationCoordinator to ensure parallel API calls (chat + cards) share
    // the same conversation_id when called simultaneously without a conversation_id.
    // ═══════════════════════════════════════════════════════════════════════════
    const isBypassMode = conversation_id === "session_test" || conversation_id === "default_conversation";

    const { conversationId: effectiveConversationId, wasCoordinated, coordinatedWith } =
      getCoordinatedConversationId(
        conversation_id,
        validated_session_id,
        user_email,
        'chat'  // Caller identifier
      );

    if (wasCoordinated) {
      console.log(`[/v2/chat/stream] Using COORDINATED conversation_id: ${effectiveConversationId} (with ${coordinatedWith})`);
    }

    console.log(`[/v2/chat/stream] conversation_id: ${effectiveConversationId}, bypass: ${isBypassMode}, coordinated: ${wasCoordinated}`);

    // FIX #1.5: Validate session_id requirement for mode='card' (v2 endpoint)
    // CRITICAL: mode='card' requires valid session_id to retrieve card context
    if (mode === "card" && (!validated_session_id || validated_session_id === "session_test")) {
      console.warn(`[/v2/chat/stream][mode=card] Invalid request: mode='card' requires valid session_id (received: ${validated_session_id || 'null'})`);

      // Return error in SSE streaming format
      return streamSSE(ctx, async (stream) => {
        await sseAdapter.writeError(stream, "Card mode requires an active session. Please start a new conversation to use card-based context.");
        await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
      });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // OPTIMIZATION: Greeting Fast-Path (Zero LLM, Zero DB calls)
    // Pre-classify question to detect greetings BEFORE any expensive operations
    // ═══════════════════════════════════════════════════════════════════════════
    const classificationResult = await getClassificationHint(user_input);
    console.log(`[/v2/chat/stream] Pre-classification: hint=${classificationResult.hint}, projects=${JSON.stringify(classificationResult.projects)}, isMultiProject=${classificationResult.isMultiProject} for "${user_input.substring(0, 50)}..."`);

    // =========================================================================
    // PERMISSION GATE: Resolve JWT groups -> check metricCategory access
    // =========================================================================
    const jwtUser = ctx.get("jwtUser");
    const resolvedPermissions = await resolvePermissions(
      jwtUser?.groups, jwtUser?.email, user_role
    );
    const gateResult = checkPermission(resolvedPermissions, classificationResult.metricCategory);

    if (!gateResult.allowed) {
      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");
          await pgSessionClient.insertSession({
            id: messageId,
            session_id: validated_session_id,
            user_email,
            conversation_id: effectiveConversationId,
            question: user_input,
            answer: gateResult.denialResponse!,
            metadata: { permission_denied: true, denied_category: gateResult.deniedCategory },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });
        } catch (e) { console.error("[PermissionGate] Session save error (non-critical):", e); }
      }
      // C3 FIX: Use writeError() for permission denial, not writeAnswer()
      return streamSSE(ctx, async (stream) => {
        await sseAdapter.writeError(stream, gateResult.denialResponse!);
        await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
      });
    }

    // CRITICAL: Skip fast-path for mode="card" - card mode needs card-aware responses
    if (classificationResult.hint === ClassificationHint.LIKELY_GREETING && mode !== "card") {
      console.log(`[/v2/chat/stream] Greeting fast-path: Returning deterministic response (no LLM, no DB)`);

      const greetingResponse = resolvedPermissions.gateActive
        ? getFilteredGreetingResponse(user_input, resolvedPermissions.allowedMcpServers)
        : getGreetingResponse(user_input);

      // NEW: Save session for greeting (enables feedback tracking)
      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");
          await pgSessionClient.insertSession({
            id: messageId,
            session_id: validated_session_id,
            user_email: user_email,
            conversation_id: effectiveConversationId,
            question: user_input,
            answer: greetingResponse,
            metadata: { greeting_fast_path: true },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });
          console.log(`[v2 Greeting] Session saved with messageId: ${messageId}`);
        } catch (error) {
          console.error("[v2 Greeting] Error saving session (non-critical):", error);
        }
      }

      // Return SSE streaming response with deterministic greeting
      ctx.header('Cache-Control', 'no-cache');
      ctx.header('Connection', 'keep-alive');

      return streamSSE(ctx, async (stream) => {
        // Stream greeting as answer tokens (SSE format)
        await sseAdapter.writeAnswer(stream, greetingResponse);

        // End the stream
        await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
      });
    }

    // =========================================================================
    // FAST-PATH: Capability queries ("What projects?", "What can you do?")
    // ZERO LLM cost - returns static response with all 37 projects and 9 services
    // Performance: <1ms vs 3-5s LLM call = 100% cost savings
    // =========================================================================
    if (classificationResult.hint === ClassificationHint.LIKELY_CAPABILITY && mode !== "card") {
      console.log(`[/v2/chat/stream] Capability fast-path: Returning deterministic response (no LLM, no DB)`);

      const capabilityResponse = resolvedPermissions.gateActive
        ? getFilteredCapabilityResponse(user_input, resolvedPermissions.allowedMcpServers)
        : getCapabilityResponse(user_input);
      if (capabilityResponse) {
        // Save session for capability response (enables feedback tracking)
        if (validated_session_id && validated_session_id !== "session_test" && user_email) {
          try {
            const { pgSessionClient } = await import("../setup");
            await pgSessionClient.insertSession({
              id: messageId,
              session_id: validated_session_id,
              user_email: user_email,
              conversation_id: effectiveConversationId,
              question: user_input,
              answer: capabilityResponse,
              metadata: { capability_fast_path: true },
              session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
            });
            console.log(`[v2 Capability] Session saved with messageId: ${messageId}`);
          } catch (error) {
            console.error("[v2 Capability] Error saving session (non-critical):", error);
          }
        }

        // Return SSE streaming response with capability listing
        ctx.header('Cache-Control', 'no-cache');
        ctx.header('Connection', 'keep-alive');

        return streamSSE(ctx, async (stream) => {
          await sseAdapter.writeAnswer(stream, capabilityResponse);
          await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
        });
      }
    }

    // =========================================================================
    // FAST-PATH: Dashboard keyword detected ("vulnerability dashboard", etc.)
    // Right-side cards API already handles these — just show static message.
    // Fixes: teamcomparison misclassification + no_project_detected errors.
    // =========================================================================
    if (classificationResult.hint === ClassificationHint.LIKELY_DASHBOARD && mode !== "card") {
      console.log(`[/v2/chat/stream] Dashboard fast-path: type=${classificationResult.detectedDashboardType} (no LLM, no DB)`);

      const dashboardResponse = getDashboardResponse(classificationResult.detectedDashboardType);

      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");
          await pgSessionClient.insertSession({
            id: messageId, session_id: validated_session_id, user_email,
            conversation_id: effectiveConversationId, question: user_input,
            answer: dashboardResponse,
            metadata: { dashboard_fast_path: true, detected_dashboard_type: classificationResult.detectedDashboardType },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });
        } catch (error) {
          console.error("[v2 Dashboard] Session save error (non-critical):", error);
        }
      }

      ctx.header('Cache-Control', 'no-cache');
      ctx.header('Connection', 'keep-alive');
      return streamSSE(ctx, async (stream) => {
        await sseAdapter.writeAnswer(stream, dashboardResponse);
        await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
      });
    }

    /* COMMENTED OUT - Sprint queries now handled by workflow
    // =========================================================================
    // SPRINT/TEAM BYPASS: Keyword-gated (NO LLM call needed)
    // Sprint keywords are unambiguous — never overlap with quality/performance/snyk.
    // Project names come from pre-classifier (classificationResult.projects).
    // REMOVED: extractIntentWithLLM() — saves ~200-500ms per non-sprint query and
    // prevents misclassification (e.g. "compare code quality" was wrongly tagged
    // as "teamcomparison" because LLM saw "compare" + "vs").
    // =========================================================================
    const SPRINT_KEYWORDS = /\b(sprint|velocity|burndown|story\s*points?|agile\s*metrics?|commitment\s*accuracy|sprint\s*report|sprint\s*data|sprint\s*metrics|sprint\s*dashboard|sprint\s*overview|team\s*dashboard|team\s*ranking|team\s*comparison|all\s*teams|all\s*apps|show\s*all\s*sprints)\b/i;
    const COMPARISON_KEYWORDS = /\b(compare|vs\.?|versus|comparison|ranking|leaderboard|top\s+\d+|best|worst)\b/i;

    const hasSprint = SPRINT_KEYWORDS.test(user_input);
    const hasComparison = COMPARISON_KEYWORDS.test(user_input);
    const sprintProjects = classificationResult.projects || [];

    if (hasSprint) {
      // Check for explicit multi-project patterns in the query text (e.g., "X and Y sprint data", "X vs Y")
      // Use negative lookaheads to allow multi-word project names (e.g., "payment portal and cmdm")
      const EXPLICIT_MULTI_PROJECT =
        /\w+(?:\s+(?!(?:vs\.?|versus)\b)\w+)*\s+(?:vs\.?|versus)\s+\w+/i.test(user_input) ||
        /\w+(?:\s+(?!and\b)\w+)*\s+and\s+\w+(?:\s+(?!(?:sprint|velocity|burndown)\b)\w+)*\s+(?:sprint|velocity|burndown)/i.test(user_input) ||
        /\b(?:sprint|velocity)\s+(?:data\s+)?(?:for\s+)?\w+(?:\s+(?!and\b)\w+)*\s+and\s+\w+/i.test(user_input);

      if (hasComparison || EXPLICIT_MULTI_PROJECT) {
        // TEAM COMPARISON: sprint + (compare keyword OR explicit multi-project pattern) → TeamComparisonService
        // NOTE: Do NOT trigger comparison based on sprintProjects.length alone — pre-classifier
        // may extract false positives (e.g., "data" from "sprint data" → "DATA LAKE ENGINEERING")
        const teamNames = sprintProjects.length >= 2
          ? sprintProjects.slice(0, 2).map(t => t.toUpperCase())
          : [];
        const teamNamesDisplay = teamNames.length >= 2 ? teamNames.join(" vs ") : "teams";
        console.log(`[v2 Team Comparison Bypass] Sprint comparison detected for: ${teamNamesDisplay} (hasSprint=${hasSprint}, hasComparison=${hasComparison}, explicitMultiProject=${EXPLICIT_MULTI_PROJECT}, projects=${sprintProjects.length})`);

        // Fetch team comparison data and generate LLM insights
        return streamSSE(ctx, async (stream) => {
          try {
            const teamComparisonService = getTeamComparisonService();

            // Fetch comparison data based on query type
            let comparisonResult;
            if (teamNames.length >= 2) {
              // Compare specific teams
              console.log(`[v2 Team Comparison] Comparing teams: ${teamNames.join(", ")}`);
              comparisonResult = await teamComparisonService.compareTeams(teamNames);
            } else if (user_input.toLowerCase().includes("top") || user_input.toLowerCase().includes("best")) {
              // Get top teams
              const topCount = parseInt(user_input.match(/top\s*(\d+)/i)?.[1] || "5");
              console.log(`[v2 Team Comparison] Fetching top ${topCount} teams`);
              const topTeams = await teamComparisonService.getTopTeams(topCount);
              comparisonResult = teamComparisonService.buildComparisonResult(topTeams);
            } else {
              // Default: get all teams for dashboard view
              console.log(`[v2 Team Comparison] Fetching all teams for dashboard`);
              const allTeams = await teamComparisonService.getAllTeams();
              // Take top 5 for insights generation to keep context manageable
              comparisonResult = teamComparisonService.buildComparisonResult(allTeams.slice(0, 5));
            }

            // Build LLM prompt for insights generation
            const teamsData = comparisonResult.teams.map(team => ({
              name: team.application_name || team.team_name,
              avg_velocity: team.avg_velocity.toFixed(1),
              consistency_score: team.consistency_score.toFixed(1),
              velocity_variance_pct: team.velocity_variance_pct.toFixed(1),
              sprint_count: team.sprint_count,
              is_kanban: team.is_kanban,  // true = Kanban team (no commitments), false = Sprint team
              work_distribution: {
                feature: team.work_distribution.feature_pct,
                enhancement: team.work_distribution.enhancement_pct,
                maintenance: team.work_distribution.maintenance_pct,
                defect: team.work_distribution.defect_pct,
              },
              sprints: team.sprints.map(s => ({
                name: s.sprint_name,
                resolved: s.completed_work,  // For Kanban teams, this is resolved_points
                commitment: s.final_commitment,  // 0 for Kanban teams
              })),
            }));

            const systemPrompt = `You are an agile metrics analyst generating sprint performance insights.
Your analysis must be data-driven with specific numbers and percentages from the data provided.
Format your response in markdown with clear sections. Use bullet points and bold text.
DO NOT use tables.

CRITICAL - KANBAN vs SPRINT TEAMS:
- **Kanban teams** (is_kanban=true): Have NO sprint commitments. Only speak about "resolved points" or "throughput".
  DO NOT mention commitment, completion percentage, or resolution rate for Kanban teams.
- **Sprint teams** (is_kanban=false): Have commitments. You can discuss commitment vs completed, resolution rates, etc.
  Resolution Rate = (completed / commitment) * 100.`;

            const userPrompt = `Analyze the following sprint velocity comparison data and provide insights in exactly 3 sections:

## Teams Being Compared
${teamsData.map(t => `
### ${t.name} ${t.is_kanban ? '(Kanban Team)' : '(Sprint Team)'}
- **Average ${t.is_kanban ? 'Throughput' : 'Velocity'}**: ${t.avg_velocity} story points/sprint
- **Consistency Score**: ${t.consistency_score}% (higher = more predictable)
- **${t.is_kanban ? 'Throughput' : 'Velocity'} Variance**: ±${t.velocity_variance_pct}%
- **Sprints Analyzed**: ${t.sprint_count}
- **Work Distribution**: Feature ${t.work_distribution.feature}%, Enhancement ${t.work_distribution.enhancement}%, Maintenance ${t.work_distribution.maintenance}%, Defect ${t.work_distribution.defect}%
- **Sprint History** (last ${t.sprints.length}): ${t.sprints.map(s => t.is_kanban
    ? `${s.name}: ${s.resolved} pts resolved`
    : `${s.name}: ${s.resolved}/${s.commitment} pts`).join(" → ")}
`).join("\n")}

## Summary
- **Most Consistent Team**: ${comparisonResult.summary.most_consistent}
- **Highest Velocity Team**: ${comparisonResult.summary.highest_velocity}
- **Most Balanced Work Distribution**: ${comparisonResult.summary.most_balanced}

Provide EXACTLY these 3 sections:

## 1. Velocity & Efficiency Insights
Provide exactly 3 bullet points:
- **Highest Velocity:** [Team name] demonstrates the highest throughput, resolving an average of [X] story points per sprint.
- **Highest Efficiency:** [Team name] shows exceptional efficiency with a Resolution Rate of [X]%, closely followed by [Team 2] at [X]%. (Skip for Kanban teams - use consistency score instead)
- **Area for Review:** [Team name] has the lowest resolution rate at [X]%, suggesting they are consistently struggling to complete planned work. (Skip for Kanban teams - use throughput variance instead)

## 2. Work Distribution Patterns
For each team, identify their dominant focus pattern:
- **Maintenance/Firefighting Focus**: High Defect + High Maintenance percentages (>25% combined)
- **Feature Focus**: Feature percentage >40%
- **Quality/Security Focus**: Quality/Security percentage >30%
- **Balanced Delivery**: No single category dominates
Format: **[Team]:** [Focus Type] - [Team] has [X]% [Category], [X]% [Category 2], indicating [interpretation]

## 3. Executive Summary
Provide exactly 4 bullet points:
- Overall completion/throughput performance across teams
- Top performer with specific numbers
- Teams needing attention or areas of concern
- Key trend or actionable recommendation

IMPORTANT: For Kanban teams, only discuss resolved points/throughput. Do NOT mention commitments or resolution rates.
Use exact numbers from the data. Keep total response under 400 words.`;

            console.log(`[v2 Team Comparison] Generating LLM insights for ${teamsData.length} teams`);

            const model = getModelForAgent("gemini-2.5-flash");
            const { text: llmInsights } = await generateText({
              model,
              system: systemPrompt,
              prompt: userPrompt,
            });

            console.log(`[v2 Team Comparison] LLM insights generated successfully`);

            // Add a header and stream the insights
            const fullResponse = `## Sprint Team Comparison: ${teamNamesDisplay}\n\n${llmInsights}\n\n---\n*See the **Sprint Comparison** card below for detailed velocity charts and radar metrics.*`;

            await sseAdapter.writeAnswer(stream, fullResponse);
            await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);

          } catch (error) {
            console.error(`[v2 Team Comparison] Error generating insights:`, error);
            // Fallback to helpful message if data fetch or LLM fails
            const fallbackMessage = `Your **Sprint Team Comparison** for ${teamNamesDisplay} is ready! Please refer to the **Sprint Comparison** card below for:\n\n• **Velocity trends** across last 6 sprints\n• **Consistency scores** (based on sprint-to-sprint variance)\n• **Work distribution** breakdown\n• **Team performance radar** charts\n\nThe comparison shows sprint velocity data, not defect metrics.`;
            await sseAdapter.writeAnswer(stream, fallbackMessage);
            await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
          }
        });

      } else if (sprintProjects.length >= 1) {
        // SPRINT DATA: sprint keyword + project(s) but NO comparison intent → single project view
        // Use the first project (most specific match). When pre-classifier extracts multiple
        // (e.g., "bookfairs" → BOOKFAIRS US + "bookfairs ca" → BOOKFAIRS CA), without comparison
        // intent the user wants single-project data, not a dashboard.
        const projectName = sprintProjects[0]!;
        console.log(`[v2 Sprint Bypass] Sprint query for project: ${projectName}, bypassing workflow (extracted ${sprintProjects.length} projects, using first)`);

        return streamSSE(ctx, async (stream) => {
          const sprintMessage = `Your sprint analysis for **${projectName.toUpperCase()}** is ready! Please refer to the **AI Insights** section below for detailed sprint metrics, velocity trends, team rankings, and actionable recommendations.`;
          await sseAdapter.writeAnswer(stream, sprintMessage);
          await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
        });

      } else {
        // DASHBOARD/OVERVIEW: sprint keyword, no projects → "team dashboard", "all teams", "sprint overview"
        console.log(`[v2 Team Comparison Bypass] Sprint dashboard/overview detected (no specific projects), fetching all teams`);

        return streamSSE(ctx, async (stream) => {
          try {
            const teamComparisonService = getTeamComparisonService();
            console.log(`[v2 Team Dashboard] Fetching all teams for dashboard`);
            const allTeams = await teamComparisonService.getAllTeams();
            const comparisonResult = teamComparisonService.buildComparisonResult(allTeams.slice(0, 5));

            // Build detailed team data for LLM insights (same structure as comparison path)
            const teamsData = comparisonResult.teams.map(team => ({
              name: team.application_name || team.team_name,
              avg_velocity: team.avg_velocity.toFixed(1),
              consistency_score: team.consistency_score.toFixed(1),
              velocity_variance_pct: team.velocity_variance_pct.toFixed(1),
              sprint_count: team.sprint_count,
              is_kanban: team.is_kanban,
              work_distribution: {
                feature: team.work_distribution.feature_pct,
                enhancement: team.work_distribution.enhancement_pct,
                maintenance: team.work_distribution.maintenance_pct,
                defect: team.work_distribution.defect_pct,
              },
              sprints: team.sprints.map(s => ({
                name: s.sprint_name,
                resolved: s.completed_work,
                commitment: s.final_commitment,
              })),
            }));

            // Generate LLM insights for dashboard
            const systemPrompt = `You are an agile metrics analyst generating a sprint team dashboard report.
Your analysis must be data-driven with specific numbers and percentages from the data provided.
Format your response in markdown with clear sections. Use bullet points and bold text.
DO NOT use tables.

CRITICAL - KANBAN vs SPRINT TEAMS:
- **Kanban teams** (is_kanban=true): Have NO sprint commitments. Only speak about "resolved points" or "throughput".
  DO NOT mention commitment, completion percentage, or resolution rate for Kanban teams.
- **Sprint teams** (is_kanban=false): Have commitments. You can discuss commitment vs completed, resolution rates, etc.
  Resolution Rate = (completed / commitment) * 100.`;

            const userPrompt = `Analyze the following sprint team dashboard data and provide insights in exactly 3 sections:

## Top Teams Overview
${teamsData.map(t => `
### ${t.name} ${t.is_kanban ? '(Kanban Team)' : '(Sprint Team)'}
- **Average ${t.is_kanban ? 'Throughput' : 'Velocity'}**: ${t.avg_velocity} story points/sprint
- **Consistency Score**: ${t.consistency_score}% (higher = more predictable)
- **${t.is_kanban ? 'Throughput' : 'Velocity'} Variance**: ±${t.velocity_variance_pct}%
- **Sprints Analyzed**: ${t.sprint_count}
- **Work Distribution**: Feature ${t.work_distribution.feature}%, Enhancement ${t.work_distribution.enhancement}%, Maintenance ${t.work_distribution.maintenance}%, Defect ${t.work_distribution.defect}%
- **Sprint History** (last ${t.sprints.length}): ${t.sprints.map(s => t.is_kanban
    ? `${s.name}: ${s.resolved} pts resolved`
    : `${s.name}: ${s.resolved}/${s.commitment} pts`).join(" → ")}
`).join("\n")}

## Summary
- **Most Consistent Team**: ${comparisonResult.summary.most_consistent}
- **Highest Velocity Team**: ${comparisonResult.summary.highest_velocity}
- **Most Balanced Work Distribution**: ${comparisonResult.summary.most_balanced}

Provide EXACTLY these 3 sections:

## 1. Velocity & Efficiency Insights
Provide exactly 3 bullet points:
- **Highest Velocity:** [Team name] demonstrates the highest throughput, resolving an average of [X] story points per sprint.
- **Highest Efficiency:** [Team name] shows exceptional efficiency with a Resolution Rate of [X]%, closely followed by [Team 2] at [X]%. (Skip for Kanban teams - use consistency score instead)
- **Area for Review:** [Team name] has the lowest resolution rate at [X]%, suggesting they are consistently struggling to complete planned work. (Skip for Kanban teams - use throughput variance instead)

## 2. Work Distribution Patterns
For each team, identify their dominant focus pattern:
- **Maintenance/Firefighting Focus**: High Defect + High Maintenance percentages (>25% combined)
- **Feature Focus**: Feature percentage >40%
- **Quality/Security Focus**: Quality/Security percentage >30%
- **Balanced Delivery**: No single category dominates
Format: **[Team]:** [Focus Type] - [Team] has [X]% [Category], [X]% [Category 2], indicating [interpretation]

## 3. Executive Summary
Provide exactly 4 bullet points:
- Overall completion/throughput performance across all teams
- Top performer with specific numbers
- Teams needing attention or areas of concern
- Key trend or actionable recommendation

IMPORTANT: For Kanban teams, only discuss resolved points/throughput. Do NOT mention commitments or resolution rates.
Use exact numbers from the data. Keep total response under 400 words.`;

            console.log(`[v2 Team Dashboard] Generating LLM insights for ${teamsData.length} teams`);

            const model = getModelForAgent("gemini-2.5-flash");
            const { text: llmInsights } = await generateText({
              model,
              system: systemPrompt,
              prompt: userPrompt,
            });

            console.log(`[v2 Team Dashboard] LLM insights generated successfully`);

            const fullResponse = `## Sprint Team Dashboard\n\n${llmInsights}\n\n---\n*See the **Sprint Comparison** card below for detailed velocity charts, work distribution, and radar metrics.*`;

            await sseAdapter.writeAnswer(stream, fullResponse);
            await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
          } catch (error) {
            console.error(`[v2 Team Dashboard] Error fetching teams:`, error);
            const fallbackMessage = `Your **Sprint Team Dashboard** is ready! Please refer to the **Sprint Comparison** card below for team velocity data, consistency scores, and work distribution charts.`;
            await sseAdapter.writeAnswer(stream, fallbackMessage);
            await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
          }
        });
      }
    }
    */
    // No sprint keywords → falls through to workflow (quality, performance, snyk, etc.)

    let msgHist = null;
    let cardContext = null;

    // CRITICAL: Retrieve context based on mode (with session_test isolation)
    if (validated_session_id && validated_session_id !== "session_test") {
      // HOLISTIC CONTEXT: Retrieve cards for ALL modes (cards are part of conversation context)
      // Cards embedded naturally in conversation - LLM gets full context regardless of mode
      // Mode="card" is just a hint to the LLM, not a gate for card retrieval
      console.log(`[v2][context] Retrieving cards for session=${validated_session_id}, mode=${mode}`);
      const cardContextClient = getCardContextClient();

      try {
        cardContext = await cardContextClient.getAllCardsInSession(
          effectiveConversationId,
          user_email || effectiveConversationId,
          MAX_CONTEXT_ITEMS
        );
        console.log(`[v2][context] Retrieved ${cardContext?.length || 0} cards for mode=${mode}`);
      } catch (error) {
        console.error(`[/v2/chat/stream] Database error retrieving cards:`, error);
        // CRITICAL: Continue without cards rather than failing the stream
        // User loses card context, but query can still proceed
        cardContext = null;
      }

      // ═══════════════════════════════════════════════════════════════════════════
      // HISTORY LOADING STRATEGY:
      // - LIKELY_GREETING fast-path already returned above (no workflow needed)
      // - For everything else: ALWAYS load history, workflow decides whether to use it
      // - StepUserQuestionClassifier uses classificationHint to include/exclude from LLM prompt
      // - StepUserQuestionClassifier passes msgHist ONLY for followup/direct (not tools)
      // - Cost: ~50ms DB call, ensures correct behavior for followups
      // ═══════════════════════════════════════════════════════════════════════════
      try {
        msgHist = await getMsgHist(user_email, effectiveConversationId, MAX_CHAT_HISTORY_TURNS);
        console.log(`[/v2/chat/stream] Loaded history: ${msgHist?.length || 0} messages (hint: ${classificationResult.hint}, projects: ${classificationResult.projectCount})`);
      } catch (error) {
        console.error(`[/v2/chat/stream][getMsgHist] Database error retrieving conversation history:`, error);
        // CRITICAL: Continue with empty msgHist rather than crashing stream
        // User loses conversation context, but query can still proceed
        msgHist = null;
      }
    }

    // A3: Push card context into conversation history so LLM sees it as session context
    // cardContext fields: cardId, cardType, projectName, rawData?.metrics, rawData?.dataframe
    if (cardContext && cardContext.length > 0) {
      const cardSummary = cardContext
        .map((c: any) => `${c.cardType} card loaded for ${c.projectName}`)
        .join('\n');
      const cardHistoryEntry = {
        question: "[Cards loaded in this session]",
        answer: `The following cards are active in this session:\n${cardSummary}`,
        toolDataArray: null
      };
      msgHist = msgHist ? [cardHistoryEntry, ...msgHist] : [cardHistoryEntry];
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // SAFETY NET: Vague query + NO history at all → ask for clarification EARLY
    // This catches edge cases before any expensive workflow/cache operations:
    //   - "wat about sfdc?" with no conversation history at all
    //   - "how about cmdm?" as first message
    // For cases WITH history, the LLM (via PROMPT_INTENT_N_QUESTYPE) evaluates
    // whether the history provides meaningful context for intent inheritance.
    // Without this basic check, vague first queries would incorrectly hit Datadog
    // ═══════════════════════════════════════════════════════════════════════════
    const isVagueFollowupPattern = /^(what\s*about|how\s*about|wat\s*about|and\s+\w+|for\s+\w+|with\s+\w+)\s*\??$/i.test(user_input.trim());
    const hasNoHistoryContext = !msgHist || msgHist.length === 0;

    // Basic safety net: vague pattern + LIKELY_FOLLOWUP classification + NO history at all
    // LLM handles evaluating whether existing history is meaningful enough to inherit from
    const isVagueWithoutAnyHistory =
      classificationResult.hint === ClassificationHint.LIKELY_FOLLOWUP &&
      classificationResult.projectCount === 1 &&
      !classificationResult.hasIntent &&
      hasNoHistoryContext &&
      isVagueFollowupPattern;

    if (isVagueWithoutAnyHistory) {
      console.log(`[v2Api] SAFETY NET: Vague query "${user_input}" + NO history → asking clarification`);
      const projectName = classificationResult.projects?.[0] || "the project";
      const clarificationMessage = `I'd like to help with ${projectName}, but I need more context. What would you like to know about it?

• **Performance metrics** (Datadog latency, load times)
• **Bugs and defects** (Jira issues)
• **Security vulnerabilities** (Snyk CVEs)
• **Code quality** (SonarQube metrics)
• **Operational status** (ServiceNow, incidents)

Please ask a more specific question like "Show bugs in ${projectName}" or "What's the performance of ${projectName}?"`;

      return streamSSE(ctx, async (stream) => {
        await sseAdapter.writeProgress(stream, "Understanding your question...");
        await sseAdapter.writeAnswer(stream, clarificationMessage);
        await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
      });
    }

    console.log("=> Starting stream function (SSE format)");
    console.log("=> Selected Model is: ", model_name);

    const latencyTracker = new LatencyTracker();
    latencyTracker.markRequestReceived();

    // --- CACHED RESULT ---
    // CRITICAL: Skip cache for mode="card" (card context varies, not cacheable)
    // CRITICAL: Skip cache for LIKELY_FOLLOWUP (followup questions reference conversation context)
    latencyTracker.markCacheCheckStart();
    let cachedAnswer: string | null = null;
    let cachedToolData: any[] | null = null;
    let cacheEntryId: string | undefined;  // NEW: Store cache entry ID for session linking
    let questionEmbedding: number[] | null = null;  // NEW: Store embedding for Milvus-based feedback lookup

    // Determine if we should skip cache
    // CRITICAL FIX: Multi-project comparisons are cacheable (even if classified as LIKELY_FOLLOWUP by old patterns)
    // Rule: Skip cache ONLY if mode="card" OR (LIKELY_FOLLOWUP AND NOT multi-project)
    const shouldSkipCache = mode === "card" ||
        (classificationResult.hint === ClassificationHint.LIKELY_FOLLOWUP && !classificationResult.isMultiProject);

    if (shouldSkipCache) {
      const reason = mode === "card"
        ? "card context not cacheable"
        : `followup with single project (${classificationResult.projectCount} project${classificationResult.projectCount !== 1 ? 's' : ''})`;
      console.log(`[v2] Skipping cache check (${reason})`);
      latencyTracker.markCacheCheckEnd(false);
    } else {
      // Log cache check attempt with project info
      console.log(`[v2] Checking cache: hint=${classificationResult.hint}, projects=${JSON.stringify(classificationResult.projects)}, isMultiProject=${classificationResult.isMultiProject}`);

      // Status message: Inform that we're checking cache (v2 SSE endpoint)
      console.log(`[v2/chat/stream] Checking cache for similar questions (conversation: ${conversation_id})`);

      const abortController = new AbortController();
      const cacheTimeoutId = setTimeout(() => {
        console.warn(`[Cache] Aborting due to ${CACHE_TIMEOUT_MS}ms timeout`);
        abortController.abort();
      }, CACHE_TIMEOUT_MS);

      try {
        // Org-wide queries (umbrella, vulnerability, infrastructure) use a lower direct match threshold
        // since they have no project names — domain validation alone prevents cross-domain false positives.
        const ORG_WIDE_CATEGORIES = ["umbrella", "vulnerability", "infrastructure", "sentinelone", "silverfort"];
        const isOrgWideQuery = ORG_WIDE_CATEGORIES.includes(classificationResult.metricCategory || "");
        const milvusResult = await checkCache(user_input, abortController.signal, isOrgWideQuery);

      let originalQuestion: string | undefined;
      if (milvusResult) {
        cachedAnswer = milvusResult.answer;
        originalQuestion = milvusResult.originalQuestion;
        cacheEntryId = milvusResult.cacheEntryId;  // NEW: Save cache entry ID for session linking
        questionEmbedding = milvusResult.embedding;  // NEW: Capture embedding for Milvus-based feedback lookup

        console.log("=> Milvus cache hit:", {
          userInput: user_input,
          originalQuestion,
          cacheEntryId,
          isSemanticMatch: user_input.toLowerCase() !== originalQuestion.toLowerCase()
        });
      }

      const pgCache = await getPostgresCacheData(
        user_input,
        abortController.signal,
        originalQuestion
      );

      if (!cachedAnswer && pgCache?.answer) {
        console.log("=> Milvus unavailable, using PostgreSQL answer fallback");
        cachedAnswer = pgCache.answer;
      }

      cachedToolData = pgCache?.toolData || null;

      if (cachedToolData) {
        console.log("=> Successfully fetched toolData:", {
          source: originalQuestion ? "semantic_match" : "exact_match",
          toolCount: cachedToolData.length
        });
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);

      if (abortController.signal.aborted || errorMsg.includes('abort')) {
        console.warn(`=> Cache check aborted after ${CACHE_TIMEOUT_MS}ms timeout`);
      } else {
        console.warn(`=> Cache check failed (${errorMsg}), treating as cache miss`);
      }

      cachedAnswer = null;
      cachedToolData = null;
    } finally {
      clearTimeout(cacheTimeoutId);
    }

      latencyTracker.markCacheCheckEnd(!!cachedAnswer);
      console.log("=> got cache response: ", cachedAnswer ? "HIT" : "MISS");
      console.log("=> got cached tool data: ", cachedToolData);
    } // End of mode !== "card" cache check (v2)

    // --- CACHED RESPONSE PATH ---
    if (cachedAnswer) {
      // Save session for v2 streaming cache hit (CRITICAL for feedback linking)
      if (validated_session_id && validated_session_id !== "session_test" && user_email) {
        try {
          const { pgSessionClient } = await import("../setup");

          await pgSessionClient.insertSession({
            id: messageId,  // Use pre-generated messageId for feedback linking
            session_id: validated_session_id,
            user_email: user_email,
            conversation_id: effectiveConversationId,
            question: user_input,
            answer: cachedAnswer,
            metadata: {
              tools: cachedToolData || [],
              cache_entry_id: cacheEntryId,  // Link session to cache entry for feedback invalidation
              cache_hit: true
            },
            session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
          });

          console.log(`✅ [v2 Streaming Cache Hit] Session saved with messageId: ${messageId}${cacheEntryId ? `, cacheEntryId: ${cacheEntryId}` : ''}`);
        } catch (error) {
          console.error("❌ [v2 Streaming Cache Hit] Error saving session (non-critical):", error);
        }
      }

      // Note: streamSSE() automatically sets Content-Type: text/event-stream
      ctx.header('Cache-Control', 'no-cache');
      ctx.header('Connection', 'keep-alive');

      return streamSSE(ctx, async (stream) => {
        await sseAdapter.writeProgress(stream, "Retrieving cached response...");

        let firstChunkTracked = false;
        const markFirstChunk = () => {
          if (!firstChunkTracked) {
            firstChunkTracked = true;
          }
        };

        const writeWithTracking = async (writeFn: () => Promise<void>) => {
          await writeFn();
          markFirstChunk();
        };

        // ✅ SIMPLIFIED: LLM generates context-aware tables - no filtering needed
        // Markdown tables are now intelligently generated by LLM based on context
        console.log("=> Streaming v2 cached response (LLM-generated markdown tables included)");

        // Send complete answer in single SSE event (no chunking)
        await sseAdapter.writeAnswer(stream, cachedAnswer);
        const _sa1 = parseStructuredAnswer(cachedAnswer);
        if (_sa1) await sseAdapter.writeStructuredAnswer(stream, _sa1);
        if (!firstChunkTracked) {
          latencyTracker.markFirstChunkSent();
          firstChunkTracked = true;
        }

        // MODE: DEFAULT - Stream toolData (tables and charts)
        // Streaming always sends tables/charts in default mode (that's its purpose)
        // Also handles consolidated responses (_individualToolData contains all original tool data)
        if (mode === "default" && cachedToolData && cachedToolData.length > 0) {
          const { transformToChartSchema } = await import('../utils/chart_adapter');

          for (const tool of cachedToolData) {
            // Stream main projectsData table
            if (tool.toolData?.projectsData?.format === "table") {
              await writeWithTracking(async () => {
                await sseAdapter.writeTable(stream, tool.toolData.projectsData);
              });

              const transformedChart = transformToChartSchema(
                tool.toolData.projectsData,
                {
                  toolName: tool.toolName,
                  projectName: tool.toolData?.projectName_fromUser
                }
              );

              if (transformedChart) {
                await writeWithTracking(async () => {
                  await sseAdapter.writeChart(stream, transformedChart);
                });
              }
            }
            // Also stream tables from _individualToolData for consolidated responses
            if (tool.toolData?._individualToolData && Array.isArray(tool.toolData._individualToolData)) {
              for (const individualTool of tool.toolData._individualToolData) {
                if (individualTool.toolData?.projectsData?.format === "table" &&
                    individualTool.toolData?.projectsData !== tool.toolData?.projectsData) {
                  await writeWithTracking(async () => {
                    await sseAdapter.writeTable(stream, individualTool.toolData.projectsData);
                  });

                  const transformedChart = transformToChartSchema(
                    individualTool.toolData.projectsData,
                    {
                      toolName: individualTool.toolName,
                      projectName: individualTool.toolData?.projectName_fromUser
                    }
                  );
                  if (transformedChart) {
                    await writeWithTracking(async () => {
                      await sseAdapter.writeChart(stream, transformedChart);
                    });
                  }
                }
              }
            }
          }
        }

        // MODE: CARD - Stream card data (SSE format via adapter)
        if (mode === "card" && cardContext && cardContext.length > 0) {
          for (const card of cardContext) {
            await writeWithTracking(async () => {
              await sseAdapter.writeCard(stream, {
                cardId: card.cardId,
                cardType: card.cardType,
                projectName: card.projectName,
                metrics: card.rawData?.metrics,
                dataframe: card.rawData?.dataframe,
              });
            });
          }
        }

        latencyTracker.markLastChunkSent();
        latencyTracker.markRequestComplete();
        if (process.env.APP_ENVIRONMENT?.toLowerCase() === "dev") {
          await sseAdapter.writeAnswer(stream, latencyTracker.formatForDisplay());
        }

        await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
      });
    }

    // --- NON-CACHED WORKFLOW PATH ---
    console.log("=> Msg Hist is: \n", msgHist);

    // C4 FIX: Use cached dbTools from resolvePermissions() instead of second DB call.
    // resolvePermissions() already called getAllowedToolsList internally and stored the result.
    const allowedTools = resolvedPermissions.dbTools || await getAllowedToolsList(resolvedPermissions.resolvedRole);
    console.log("=> Allowed Tools for user are: ", allowedTools);

    // ============================================================================
    // CROSS-SESSION SEMANTIC FEEDBACK LOOKUP (30 days, all users) - V2
    // Combines negative (global) + positive (project-scoped) with token budget
    // ============================================================================
    // PRIVACY: user_email is STRIPPED before LLM injection
    // RATIO: 2 negative + 1 positive (defensive bias)
    // TOKEN BUDGET: 1000 tokens max (~4000 chars) to prevent context bloat
    // OPTIMIZATION: Uses Milvus embedding from cache check (O(log n) vs O(n) word-based)
    // ============================================================================
    let feedbackContext: FeedbackHistoryItem[] | null = null;

    if (validated_session_id && validated_session_id !== "session_test") {
      try {
        const { pgSessionClient } = await import("../setup");

        // OPTIMIZATION: Reuse projects from pre-classification (eliminates redundant extractProjectNamesFromText call)
        // Pre-classification at line 276 already computed projects via extractProjectNamesFromText
        const projectNames = classificationResult.projects;

        // Step 1: Fetch negative feedback via Milvus (faster) with word-based fallback
        // Uses pre-computed embedding from cache check for O(log n) lookup
        const negativeFeedback = await pgSessionClient.getSemanticNegativeFeedbackViaMilvus(
          user_input,
          questionEmbedding,  // From cache check (null if cache was skipped)
          milvusCache,        // Milvus client for vector search
          { days: FEEDBACK_CONFIG.ttlDays, limit: FEEDBACK_CONFIG.negativeFeedbackLimit, minSimilarity: FEEDBACK_CONFIG.minSimilarity, projectNames }
        );

        // Step 3: Fetch positive feedback (project-scoped, up to 1 item)
        let positiveFeedback: typeof negativeFeedback = [];
        if (projectNames.length > 0) {
          positiveFeedback = await pgSessionClient.getSemanticPositiveFeedback(
            user_input,
            { days: FEEDBACK_CONFIG.ttlDays, limit: FEEDBACK_CONFIG.positiveFeedbackLimit, minSimilarity: FEEDBACK_CONFIG.minSimilarity, projectNames }
          );
        }

        // Step 4: Combine feedback
        const combinedFeedback = [...negativeFeedback, ...positiveFeedback];

        // Step 5: Apply token budget (2:1 ratio enforced in applyTokenBudget)
        const budgetedFeedback = applyTokenBudget(combinedFeedback, MAX_FEEDBACK_TOKENS);

        // Step 6: Map to FeedbackHistoryItem (strip user_email for privacy)
        if (budgetedFeedback.length > 0) {
          feedbackContext = budgetedFeedback.map(fb => ({
            question: fb.question,
            answer: fb.answer.substring(0, 500), // Truncate for prompt size
            feedback_text: fb.feedback_text,
            similarity_score: fb.similarity_score,
            feedback_type: fb.feedback_type,
          }));

          const negCount = feedbackContext.filter(f => f.feedback_type === 'negative').length;
          const posCount = feedbackContext.filter(f => f.feedback_type === 'positive').length;
          console.log(`[v2][Feedback] Injecting ${negCount} negative + ${posCount} positive feedbacks (cross-session, 30 days, Milvus-optimized)`);
        }
      } catch (error) {
        console.error("[v2][Feedback] Error fetching cross-session feedback (non-critical):", error);
      }
    }

    const runtimeContext = new RuntimeContext<AgentRuntimeContextType>();
    runtimeContext.set("selectedModel", model_name);
    runtimeContext.set("userTools", allowedTools);
    runtimeContext.set("latencyTracker", latencyTracker);
    runtimeContext.set("feedbackContext", feedbackContext);  // Pass feedback context via runtimeContext

    latencyTracker.markWorkflowStart();

    const streamMastraWorkflow = await UserQuesHandlerStreaming(
      user_input,  // CLEAN: Use original user input (NOT enhanced)
      model_name,
      mastraMCPClient,
      msgHist,
      cardContext,
      mode,
      feedbackContext,  // NEW: Pass feedback as separate parameter
    );

    // CRITICAL: Do NOT await streamVNext (returns AsyncIterator, not Promise)
    const result = streamMastraWorkflow.streamVNext({
      inputData: {
        question: user_input,  // CLEAN: Use original user input (NOT enhanced)
        msgHist: msgHist,
        cardContext: cardContext || null,
        mode: mode || "default",
        classificationHint: classificationResult.hint, // OPTIMIZATION: Pass hint to workflow for fast-path
        classification: classificationResult, // OPTIMIZATION: Full pre-classification result for downstream use
        feedbackContext: feedbackContext,  // NEW: Pass feedback context to workflow
      },
      runtimeContext: runtimeContext,
    });

    const stepNameMapping = {
      StepUserQuestionClassifier: "Understanding your question...",
      "toolsWorkflow.StepCheckProjectName": "Identifying applications...",
      StepGreetingResponse: "Preparing response...",
      StepCheckProjectName: "Identifying applications...",
      "toolsWorkflow.StepUserQuestionIntent": "Determining what data to fetch...",
      "toolsWorkflow.StepQueryDecompose": "Breaking down your request...",
      "toolsWorkflow.toolCallWorkflowMain.StepToolCallConcurrent":
        "Fetching data from monitoring tools...",
      "toolsWorkflow.toolCallWorkflowMain.StepGenerateResponse":
        "Analyzing results...",
      "toolsWorkflow.toolCallWorkflowMain.toolCallWorkflow.StepGenerateResponse":
        "Analyzing results...",
      "toolsWorkflow.StepFinalAggregatedResponse": "Preparing your answer...",
    };

    let finalRespWasStreamed = false;
    let firstChunkTracked = false;

    const markFirstChunkIfNeeded = () => {
      if (!firstChunkTracked) {
        latencyTracker.markFirstChunkSent();
        firstChunkTracked = true;
      }
    };

    // streamSSE automatically sets Content-Type: text/event-stream
    ctx.header('Cache-Control', 'no-cache');
    ctx.header('Connection', 'keep-alive');

    return streamSSE(ctx, async (stream) => {
      let streamCompleted = false;
      let endSignalSent = false;  // FIXED: Track end signal status

      try {
        for await (const chunk of result) {
          console.log(chunk);

          if (chunk.type === "workflow-step-start") {
            try {
              const chunkData = chunk.payload as any;
              if (chunkData.stepName in stepNameMapping) {
                await sseAdapter.writeProgress(
                  stream,
                  stepNameMapping[chunkData.stepName as keyof typeof stepNameMapping]
                );
                markFirstChunkIfNeeded();
              }
            } catch (e) {
              console.log(e);
            }
          } else if (
            chunk.type === "workflow-step-output" &&
            chunk.payload?.output
          ) {
            try {
              let outputData: any;
              const chunkData = chunk.payload.output as any;

              if (chunkData.payload) {
                try {
                  if (typeof chunkData.payload.output === "string") {
                    outputData = JSON.parse(chunkData.payload.output);
                  } else if (typeof chunkData.payload.output === "object") {
                    outputData = chunk.payload.output;
                  } else {
                    console.warn("Unexpected output type:", typeof chunk.payload.output);
                    continue;
                  }
                } catch (parseErr) {
                  console.error("=> Failed to parse workflow output:", parseErr);
                  continue;
                }

                console.log("=> Output data is: ", outputData)
                if (outputData && outputData.type === "token" && outputData.data) {
                  console.log("=> Got streaming Data")
                  console.log(JSON.stringify(outputData));
                  await sseAdapter.writeAnswer(stream, outputData.data);
                  markFirstChunkIfNeeded();
                }
              } else {
                if (chunkData && chunkData.type === "status" && chunkData.status) {
                  await sseAdapter.writeProgress(stream, chunkData.status);
                  markFirstChunkIfNeeded();
                }
              }
            } catch (e) {
              console.error("Error parsing JSON line:", e);
            }
          } else if (
            chunk.type === "workflow-step-result" &&
            chunk.payload?.output &&
            chunk.from === "WORKFLOW"
          ) {
            if (chunk.payload?.output.finalResponse) {
              console.log("=> Workflow finished");
              latencyTracker.markWorkflowEnd();

              if (!finalRespWasStreamed) {
                console.log("=> Stream final response now");
                const finalWorkflowResp = chunk.payload.output.finalResponse;
                const quesType = chunk.payload.output.userQuesType;
                const chartData = chunk.payload.output.chartData;
                const toolDataArray = chunk.payload.output.toolDataArray;

                console.log("=> Final Response Type: ", quesType);

                // Stream final response for ALL question types (detailed, comparison, direct)
                console.log("=> Final Response: ", finalWorkflowResp);

                // ✅ SIMPLIFIED: LLM generates context-aware tables - no filtering needed
                // Markdown tables are now intelligently generated by LLM based on context
                // Send complete answer in single SSE event (no chunking)
                await sseAdapter.writeAnswer(stream, finalWorkflowResp);
                const _sa2 = parseStructuredAnswer(finalWorkflowResp);
                if (_sa2) await sseAdapter.writeStructuredAnswer(stream, _sa2);
                markFirstChunkIfNeeded();

                // MODE: DEFAULT - Stream charts and tables
                // Streaming always sends charts in default mode
                if (mode === "default" && chartData && chartData.length > 0) {
                  for (const chart of chartData) {
                    await sseAdapter.writeChart(stream, chart);
                  }
                }

                // Streaming always sends tables in default mode
                // Also handles consolidated responses (_individualToolData contains all original tool data)
                if (mode === "default" && toolDataArray && toolDataArray.length > 0) {
                  for (const tool of toolDataArray) {
                    // Stream main projectsData table
                    if (tool.toolData?.projectsData?.format === "table") {
                      await sseAdapter.writeTable(stream, tool.toolData.projectsData);
                    }
                    // Also stream tables from _individualToolData for consolidated responses
                    if (tool.toolData?._individualToolData && Array.isArray(tool.toolData._individualToolData)) {
                      for (const individualTool of tool.toolData._individualToolData) {
                        if (individualTool.toolData?.projectsData?.format === "table" &&
                            individualTool.toolData?.projectsData !== tool.toolData?.projectsData) {
                          await sseAdapter.writeTable(stream, individualTool.toolData.projectsData);
                        }
                      }
                    }
                  }
                }

                // MODE: CARD - Stream card data (SSE format via adapter)
                if (mode === "card" && cardContext && cardContext.length > 0) {
                  for (const card of cardContext) {
                    await sseAdapter.writeCard(stream, {
                      cardId: card.cardId,
                      cardType: card.cardType,
                      projectName: card.projectName,
                      metrics: card.rawData?.metrics,
                      dataframe: card.rawData?.dataframe,
                    });
                  }
                }

                latencyTracker.markLastChunkSent();
                latencyTracker.markRequestComplete();
                finalRespWasStreamed = true;

                // Determine if we'll cache this response (used for cache_entry_id linking)
                // FIX: Use hasAllToolsSucceeded to prevent caching of tool call errors
                const willCacheV2 = mode !== "card" && validated_session_id && hasAllToolsSucceeded(toolDataArray);

                // Generate cache entry ID BEFORE session save (for feedback → cache invalidation linking)
                const workflowCacheEntryId = willCacheV2 ? uuidv4() : undefined;

                // Save session for v2 streaming workflow success (CRITICAL for feedback linking)
                if (validated_session_id && validated_session_id !== "session_test" && user_email) {
                  try {
                    const { pgSessionClient } = await import("../setup");

                    await pgSessionClient.insertSession({
                      id: messageId,  // Use pre-generated messageId for feedback linking
                      session_id: validated_session_id,
                      user_email: user_email,
                      conversation_id: effectiveConversationId,
                      question: user_input,
                      answer: finalWorkflowResp as string,
                      metadata: {
                        tools: toolDataArray || [],
                        cache_entry_id: workflowCacheEntryId,  // Link session to cache entry for feedback invalidation
                        cache_hit: false
                      },
                      session_expire_ts: new Date(Date.now() + 24 * 60 * 60 * 1000)
                    });

                    console.log(`✅ [v2 Streaming Workflow] Session saved with messageId: ${messageId}${workflowCacheEntryId ? `, cacheEntryId: ${workflowCacheEntryId}` : ''}`);
                  } catch (error) {
                    console.error("❌ [v2 Streaming Workflow] Error saving session (non-critical):", error);
                  }
                }

                if (process.env.APP_ENVIRONMENT?.toLowerCase() === "dev") {
                  await sseAdapter.writeAnswer(stream, latencyTracker.formatForDisplay());
                }

                streamCompleted = true;
                endSignalSent = true;  // Will be sent after this block

                // CRITICAL: Skip caching for mode="card" (card context varies, not cacheable)
                // CRITICAL: Skip when no toolData (followup/clarification questions)
                // CRITICAL: Validate session_id exists
                if (streamCompleted && willCacheV2) {
                  setTimeout(async () => {
                    try {
                      await addQuestionAnswerToMilvusNPGDB(
                        user_input,
                        finalWorkflowResp as string,
                        validated_session_id,
                        user_email,
                        effectiveConversationId,  // FIX: Use effectiveConversationId (always string, never undefined)
                        toolDataArray,
                        true,  // addToCache
                        workflowCacheEntryId,  // Pass pre-generated ID for session-cache linking
                      );
                    } catch (err) {
                      console.error(`=> Background cache write failed for conversation ${effectiveConversationId}:`, err);
                    }
                  }, 0);
                } else if (mode === "card") {
                  console.log(`[v2][mode=card] Skipping cache write (card context not cacheable)`);
                } else if (!hasAllToolsSucceeded(toolDataArray)) {
                  console.log(`[v2] Skipping cache write (tool errors or no toolData)`);
                } else if (!validated_session_id) {
                  console.warn(`[v2] Skipping cache write (no validated_session_id)`);
                }
              }
            }
          }
        }

        await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
        endSignalSent = true;
      } catch (err) {
        console.error("=> Streaming error:", err);
        const errorMsg = err instanceof Error ? err.message : String(err);

        // FIXED (Issue #6): Always track error latency
        latencyTracker.markErrorOccurred(errorMsg, 'streaming');

        // Mark workflow end (idempotent)
        latencyTracker.markWorkflowEnd();

        // Mark first chunk if never sent (for TTFB calculation)
        if (!firstChunkTracked) {
          latencyTracker.markFirstChunkSent();
          firstChunkTracked = true;
        }

        // Mark last chunk (error is the "last chunk")
        latencyTracker.markLastChunkSent();

        // Mark request complete (always)
        latencyTracker.markRequestComplete();
        // Send error message
        try {
          await sseAdapter.writeError(stream, "An error occurred during streaming. Please try again.");
        } catch (writeErr) {
          console.error("=> Failed to write error message:", writeErr);
        }

        // CRITICAL FIX: Always send end signal, even after error
        try {
          await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
          endSignalSent = true;
        } catch (endErr) {
          console.error("=> Failed to write end signal:", endErr);
          // Stream might already be closed, this is expected
        }
      } finally {
        console.log(`=> Stream completed (SSE): ${streamCompleted ? 'success' : 'error'}`);

        // SAFETY NET: If end signal wasn't sent, try one last time
        if (!endSignalSent) {
          try {
            await sseAdapter.writeEnd(stream, messageId, effectiveConversationId);
            console.log("=> End signal sent in finally block (safety net)");
          } catch {
            // Stream definitely closed, ignore
          }
        }
      }
    });
  },
);

export default v2Api;
