import { MilvusClient as MilvusNodeClient } from "@zilliz/milvus2-sdk-node";
// Assuming an LLM helper and embedding function exist in helpers.ts
import { AgentQnA } from "../agents/agents";
import { openai, createOpenAI } from "@ai-sdk/openai";
import { embed } from "ai";
import { v4 as uuidv4 } from "uuid";
import { PostgresClient } from "./PostgresClient";
import {
  validateProjectAndTimeMatch,
  initializeSemanticSimilarity,
} from "../utils/hybrid-similarity";
import { detectCacheDomain } from "../utils/intentKeywords";

const openAI = createOpenAI({
  apiKey: process.env.OPENAI_API_KEY as string,
});

// ============================================================================
// CACHE THRESHOLDS & CONFIGURATION (DUAL-PATH SYSTEM)
// ============================================================================
// DIRECT MATCH: Score ≥0.95 → Immediate cache hit (no validation needed)
// High confidence semantic match, accept directly
const DIRECT_MATCH_THRESHOLD = 0.95;

// SMART MATCH: Score 0.80-0.89 → Requires project + time validation
// Medium confidence, needs project/time period validation to prevent false positives
const SMART_MATCH_THRESHOLD = 0.80;

// LLM VERIFICATION: Score 0.70-0.79 → Optional LLM verification (if enabled)
// Low confidence, requires expensive LLM check (controlled by USE_LLM_FOR_CACHING flag)
const CACHE_MIN_THRESHOLD = parseFloat(process.env.CACHE_MIN_THRESHOLD || '0.70');

// LLM Verification Control: Enable LLM fallback for cache misses (default: false = ZERO LLM)
// When false: Skip LLM verification tier entirely (instant cache checks)
// When true: Fall back to LLM for scores 0.70-0.79 (slower, higher accuracy)
const USE_LLM_FOR_CACHING = process.env.USE_LLM_FOR_CACHING === "true";

export class MilvusCacherClient {
  public client: MilvusNodeClient;
  private collectionName: string;
  private pgClient: PostgresClient;
  private hoursToExpire: number;
  // FIX: Configurable timeouts with enforced minimums
  private searchTimeout: number;
  private insertTimeout: number;
  private embeddingTimeout: number;
  // Connection details for reconnection
  private address: string;
  private username: string;
  private password: string;
  // Schema cache: Track which fields exist in the collection
  private hasProjectsField: boolean | null = null;
  private hasTimePeriodField: boolean | null = null;

  constructor({
    address,
    username,
    password,
    pgClient,
    hoursToExpire,
    token,
    collection_name,
    stats_collection_name,
    searchTimeout,
    insertTimeout,
    embeddingTimeout,
  }: {
    address: string;
    username: string;
    password: string;
    pgClient: PostgresClient;
    hoursToExpire?: number;
    token?: string;
    collection_name?: string;
    stats_collection_name?: string;
    // Configurable timeout parameters (aligned with 5s cache timeout)
    searchTimeout?: number;      // Default: 3000ms, Min: 2000ms
    insertTimeout?: number;      // Default: 3000ms, Min: 2000ms
    embeddingTimeout?: number;   // Default: 3000ms, Min: 2000ms
  }) {
    // Connection details should come from a config or env variables
    this.pgClient = pgClient;
    this.address = address;
    this.username = username;
    this.password = password;

    // FIX: Enforce reasonable timeouts aligned with cache timeout (5s total)
    // Reduced from 25s to 3s - cache operations should be fast or fail quickly
    // Search: Min 2s, Default 3s (Milvus search typically <1s)
    // Insert: Min 2s, Default 3s (async, can be longer)
    // Embedding: Min 2s, Default 3s (OpenAI embedding typically <1s)
    this.searchTimeout = Math.max(searchTimeout || 3000, 2000);
    this.insertTimeout = Math.max(insertTimeout || 3000, 2000);
    this.embeddingTimeout = Math.max(embeddingTimeout || 3000, 2000);

    if (searchTimeout && searchTimeout < 2000) {
      console.warn(`[MilvusClient] searchTimeout ${searchTimeout}ms below minimum, enforced to 2000ms`);
    }
    if (insertTimeout && insertTimeout < 2000) {
      console.warn(`[MilvusClient] insertTimeout ${insertTimeout}ms below minimum, enforced to 2000ms`);
    }
    if (embeddingTimeout && embeddingTimeout < 2000) {
      console.warn(`[MilvusClient] embeddingTimeout ${embeddingTimeout}ms below minimum, enforced to 2000ms`);
    }

    // Fix Winston logger colorizer error by setting log level explicitly
    this.client = new MilvusNodeClient({
      address,
      username,
      password,
      logLevel: 'info',  // Prevents Winston colorizer from using undefined log levels
      timeout: this.searchTimeout  // Use configured timeout for connection
    });
    this.collectionName =
      collection_name || (process.env.MILVUS_COLLECTION_NAME as string);

    this.hoursToExpire = hoursToExpire || 3;

    console.log("=> Milvus collection:", this.collectionName);
    console.log(`=> Milvus timeouts: search=${this.searchTimeout}ms, insert=${this.insertTimeout}ms, embedding=${this.embeddingTimeout}ms`);
  }

  /**
   * Timeout wrapper to prevent indefinite hangs on Milvus operations
   * @param operation - Promise to execute
   * @param timeoutMs - Timeout in milliseconds
   * @param operationName - Operation name for error messages
   */
  private async withTimeout<T>(
    operation: Promise<T>,
    timeoutMs: number,
    operationName: string
  ): Promise<T> {
    return Promise.race([
      operation,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error(`${operationName} timeout after ${timeoutMs}ms`)),
          timeoutMs
        )
      )
    ]);
  }

  /**
   * Check schema and cache which optional fields exist
   * This enables backward compatibility with old collections missing new fields
   */
  private async checkSchemaFields(): Promise<void> {
    // Only check once per instance
    if (this.hasProjectsField !== null) {
      return;
    }

    try {
      const desc = await this.client.describeCollection({
        collection_name: this.collectionName
      });

      this.hasProjectsField = desc.schema.fields.some((f: any) => f.name === 'projects');
      this.hasTimePeriodField = desc.schema.fields.some((f: any) => f.name === 'time_period');

      if (!this.hasProjectsField || !this.hasTimePeriodField) {
        console.log(`[MilvusClient] Schema detection: projects=${this.hasProjectsField}, time_period=${this.hasTimePeriodField} (will use regex fallback for missing fields)`);
      }
    } catch (error) {
      console.warn('[MilvusClient] Failed to check schema, assuming old schema (will use regex fallback):', error);
      this.hasProjectsField = false;
      this.hasTimePeriodField = false;
    }
  }

  // REMOVED: extractKeywords() method - replaced with regex-based extraction
  // Old method used 300-800ms LLM call to extract ProjectName, Region, Intent
  // New approach: Use extractMetadataFromQuestion() from semantic-similarity.ts (10-50ms)

  /**
   * Compare project name arrays (order-independent set equality)
   *
   * Rules:
   * - Both empty = match (generic questions)
   * - One empty, other specific = NO match (generic↔specific rejected)
   * - Both have projects = SET EQUALITY required (same projects, any order)
   *   Single-project queries must NOT match multi-project cache entries.
   *
   * @param userProjects - Project names from user question
   * @param cachedProjects - Project names from cached question
   * @returns true if projects match exactly (as sets)
   */
  private compareProjects(userProjects: string[], cachedProjects: string[]): boolean {
    // Case 1: Both empty = generic questions = match ✅
    if (userProjects.length === 0 && cachedProjects.length === 0) {
      return true;
    }

    // Case 2: ✅ FIX BUG #2 - Strict Mode: Disallow generic↔specific matching
    // One is generic and the other is specific = NO MATCH
    if (userProjects.length === 0 || cachedProjects.length === 0) {
      console.log(`[compareProjects] STRICT MODE: Rejecting generic↔specific match: ` +
                  `user=[${userProjects.join(',')}] vs cached=[${cachedProjects.join(',')}]`);
      return false;  // Force cache miss for mixed generic/specific
    }

    // Case 3: SET EQUALITY - both project sets must be identical (order-independent)
    // Single-project queries must NOT match multi-project cache entries and vice versa
    const userSet = new Set(userProjects.map(p => p.toLowerCase()));
    const cachedSet = new Set(cachedProjects.map(p => p.toLowerCase()));

    // Both directions: user ⊆ cached AND cached ⊆ user
    if (userSet.size !== cachedSet.size) {
      console.log(`[compareProjects] ❌ Project count mismatch: user(${userSet.size})=[${userProjects.join(',')}] vs cached(${cachedSet.size})=[${cachedProjects.join(',')}]`);
      return false;
    }

    const allMatch = [...userSet].every(p => cachedSet.has(p));

    if (allMatch) {
      console.log(`[compareProjects] ✅ Project sets match exactly: [${userProjects.join(',')}] = [${cachedProjects.join(',')}]`);
    } else {
      console.log(`[compareProjects] ❌ Project sets differ: user=[${userProjects.join(',')}] vs cached=[${cachedProjects.join(',')}]`);
    }

    return allMatch;
  }

  public async searchCache(
    question: string,
    signal?: AbortSignal,
    thresholdScore: number = SMART_MATCH_THRESHOLD,
    minThresholdScore: number = CACHE_MIN_THRESHOLD,
    isOrgWide: boolean = false,
  ): Promise<{
    answer: string;
    originalQuestion: string;
    cacheEntryId: string;
    embedding: number[];
    project_names?: string[];  // OPTIMIZATION: Return extracted projects for reuse
    time_period?: string;       // OPTIMIZATION: Return extracted time period for reuse
  } | null> {
    // Check abort before embedding
    if (signal?.aborted) {
      throw new Error('Search aborted');
    }

    // Initialize project mapping cache (fast, uses file cache)
    await initializeSemanticSimilarity();

    // LAZY EXTRACTION: Metadata extraction moved AFTER Milvus search
    // - Direct match (≥0.90): NO extraction, reuse matched question's metadata (0ms)
    // - Smart match (0.80-0.89): Lazy extract only when needed
    // - Cache miss (<0.80): Lazy extract for caching

    //console.log("=> Creating embeddings")
    // FIX: Use configured embedding timeout (default 30s, min 10s)
    const { embedding } = await this.withTimeout(
      embed({
        model: openAI.textEmbeddingModel("text-embedding-3-small"),
        value: question.toLocaleLowerCase(),
        abortSignal: signal,  // Propagate abort signal to prevent wasted API calls on timeout
      }),
      this.embeddingTimeout,  // Configurable timeout for OpenAI embedding API
      'OpenAI embedding'
    );
    const currentEpoch = Math.floor(Date.now() / 1000);
    //console.log("=> Got embeddings")

    // Check abort before Milvus query
    if (signal?.aborted) {
      throw new Error('Search aborted before Milvus query');
    }

    // BACKWARD COMPATIBILITY: Check which fields exist in schema
    await this.checkSchemaFields();

    // Build output_fields array based on schema (only request fields that exist)
    const outputFields = ["id", "user_question", "user_answer"];
    if (this.hasProjectsField) {
      outputFields.push("projects");
    }
    if (this.hasTimePeriodField) {
      outputFields.push("time_period");
    }

    // FIX: Use configured search timeout (default 60s, min 60s)
    const searchResults = await this.withTimeout(
      this.client.search({
        collection_name: this.collectionName,
        top_k: 5,
        vector: embedding,
        filter: `ts_epoch_expiry > ${currentEpoch}`,
        output_fields: outputFields,  // Dynamically built based on schema
      }),
      this.searchTimeout,  // Configurable timeout for Milvus gRPC search
      'Milvus search'
    );

    // LAZY METADATA EXTRACTION: Only extract if needed for validation/caching
    let currentProjectNames: string[] | null = null;
    let currentTimePeriod: string | null = null;

    // Helper function to lazy-load metadata (extract only once when first needed)
    const getMetadata = async () => {
      if (currentProjectNames === null) {
        try {
          const { extractMetadataFromQuestion } = await import("../utils/semantic-similarity");
          const metadata = await extractMetadataFromQuestion(question);  // Auto-detects path with multi-path fallback
          currentProjectNames = metadata.projects;
          currentTimePeriod = metadata.time_period;
        } catch (error) {
          console.error("[MilvusClient] Failed to extract metadata in getMetadata():", error);
          // Fallback to empty metadata
          currentProjectNames = [];
          currentTimePeriod = "NA";
        }
      }
      return { currentProjectNames, currentTimePeriod };
    };

    // Debug: Log all search results (disabled for cleaner output)
    // for (const result of searchResults.results) {
    //   console.log(
    //     `Question: ${result.user_question}, ID: ${result.id}, Score: ${result.score}`,
    //   );
    // }

    let relevantAnswerID: string | null = null;

    // FIX H4: Explicit length check and null validation for score
    if (searchResults.results && searchResults.results.length > 0) {
      const topHit = searchResults.results[0];
      const score = topHit?.score as number;

      if (topHit?.score != null && score >= thresholdScore) {
        const cachedQuestion = topHit.user_question as string;

        // DUAL-PATH CACHE SYSTEM:
        // Path 1: Direct Match (≥0.95, or ≥0.80 for org-wide) → Immediate cache hit, REUSE metadata (0ms extraction)
        // Path 2: Smart Match (0.80-0.89) → Lazy extract + read stored metadata
        // Org-wide queries (umbrella, vulnerability, infrastructure) have no project names
        // to validate, so domain validation alone prevents cross-domain false positives.
        const effectiveDirectThreshold = isOrgWide ? thresholdScore : DIRECT_MATCH_THRESHOLD;

        if (score >= effectiveDirectThreshold) {
          // Path 1: DIRECT MATCH (≥0.90) - High confidence, accept immediately
          relevantAnswerID = topHit?.user_answer as string;

          // OPTIMIZATION: Reuse matched question's metadata for caching NEW question
          // Since semantic similarity is ≥0.90, the project/time context is likely identical

          // FIX: Safe JSON parsing with type validation and error handling
          let cachedProjects: string[] = [];
          if (topHit.projects) {
            if (typeof topHit.projects === 'string' && topHit.projects.trim().length > 0) {
              try {
                const parsed = JSON.parse(topHit.projects);
                // Validate it's an array of strings
                if (Array.isArray(parsed) && parsed.every(p => typeof p === 'string')) {
                  cachedProjects = parsed;
                } else {
                  console.warn(`[MilvusClient] Invalid projects format (expected string[]): ${typeof parsed}`, parsed);
                  cachedProjects = [];
                }
              } catch (error) {
                console.error(`[MilvusClient] Failed to parse projects JSON for entry ${topHit.id}:`, error);
                cachedProjects = []; // Graceful fallback
              }
            } else if (Array.isArray(topHit.projects)) {
              // Schema changed to array type - use directly
              cachedProjects = topHit.projects.filter((p: any) => typeof p === 'string');
            }
          }

          // FIX: Type-safe time period extraction
          const cachedTimePeriod = (typeof topHit.time_period === 'string' && topHit.time_period)
            ? topHit.time_period
            : "NA";

          // Store reused metadata for later caching (if this is a new question)
          currentProjectNames = cachedProjects;  // Reuse instead of extract! ✅
          currentTimePeriod = cachedTimePeriod;  // Reuse instead of extract! ✅

          // ✅ DOMAIN VALIDATION (No Schema Change)
          // Detect domain of BOTH questions - must match for cache hit
          const userDomain = detectCacheDomain(question);
          const cachedDomain = detectCacheDomain(cachedQuestion);

          // If both have detected domains and they differ → SKIP
          if (userDomain && cachedDomain && userDomain !== cachedDomain) {
            console.log(`=> Cache SKIP (Direct Match - domain mismatch): user=${userDomain}, cached=${cachedDomain}, score=${score.toFixed(3)}`);
            relevantAnswerID = null;  // Invalidate - fall through to workflow
          } else {
            console.log(`=> Cache HIT (Direct Match): score=${score.toFixed(3)}, domain=${userDomain || 'generic'}, reused metadata: projects=${JSON.stringify(cachedProjects)}, time=${cachedTimePeriod}`);
          }
        } else {
          // Path 2: SMART MATCH (0.80-0.89) - Apply project + time validation

          // LAZY EXTRACTION: Extract from user question only when needed (direct match skips this!)
          const { currentProjectNames: userProjects, currentTimePeriod: userTimePeriod } = await getMetadata();  // ← Lazy extraction! ✅

          // FIX: Safe dynamic import with error handling
          let extractProjectNamesFromText: any;
          let extractTimePeriodFromText: any;
          let moduleLoadSuccess = false;

          try {
            const module = await import("../utils/semantic-similarity");
            extractProjectNamesFromText = module.extractProjectNamesFromText;
            extractTimePeriodFromText = module.extractTimePeriodFromText;
            moduleLoadSuccess = true;
          } catch (error) {
            console.error("[MilvusClient] Failed to load semantic-similarity module:", error);
            // Fallback: Skip smart match validation, will fall through to LLM verification or return null
            console.log("=> Cache SKIP (Smart Match - module load failure)");
          }

          // Only perform smart match validation if module loaded successfully
          if (moduleLoadSuccess) {
            // FIX: Safe JSON parsing with type validation and error handling
            let cachedProjects: string[] = [];
            if (topHit.projects) {
              if (typeof topHit.projects === 'string' && topHit.projects.trim().length > 0) {
                try {
                  const parsed = JSON.parse(topHit.projects);
                  // Validate it's an array of strings
                  if (Array.isArray(parsed) && parsed.every(p => typeof p === 'string')) {
                    cachedProjects = parsed;
                  } else {
                    console.warn(`[MilvusClient] Invalid projects format in cached entry, extracting from question`);
                    cachedProjects = extractProjectNamesFromText(cachedQuestion);
                  }
                } catch (error) {
                  console.error(`[MilvusClient] Failed to parse projects, extracting from question:`, error);
                  cachedProjects = extractProjectNamesFromText(cachedQuestion); // Fallback to extraction
                }
              } else if (Array.isArray(topHit.projects)) {
                // Schema changed to array type - use directly
                cachedProjects = topHit.projects.filter((p: any) => typeof p === 'string');
              } else {
                // No valid projects field - extract from question
                cachedProjects = extractProjectNamesFromText(cachedQuestion);
              }
            } else {
              // OLD ENTRIES: 10-50ms fallback extraction
              cachedProjects = extractProjectNamesFromText(cachedQuestion);
            }

            // FIX: Type-safe time period extraction
            const cachedTimePeriod = (typeof topHit.time_period === 'string' && topHit.time_period)
              ? topHit.time_period
              : extractTimePeriodFromText(cachedQuestion);  // Fallback for old entries

            // Compare metadata directly
            const projectMatch = this.compareProjects(userProjects, cachedProjects);
            const timeMatch = userTimePeriod === cachedTimePeriod;

            // ✅ DOMAIN VALIDATION (No Schema Change)
            // Detect domain of BOTH questions - must match for cache hit
            const userDomain = detectCacheDomain(question);
            const cachedDomain = detectCacheDomain(cachedQuestion);
            // Domain match: both null (generic), both same, or one is null (generic can match specific)
            const domainMatch = !userDomain || !cachedDomain || userDomain === cachedDomain;

            if (projectMatch && timeMatch && domainMatch) {
              relevantAnswerID = topHit?.user_answer as string;
              console.log(`=> Cache HIT (Smart Match): score=${score.toFixed(3)}, domain=${userDomain || 'generic'}, projects=${JSON.stringify(cachedProjects)}, time=${cachedTimePeriod}`);
            } else {
              console.log(`=> Cache SKIP (Smart Match Failed): score=${score.toFixed(3)}, ` +
                          `projectMatch=${projectMatch}, timeMatch=${timeMatch}, domainMatch=${domainMatch}, ` +
                          `domain: user=${userDomain || 'generic'} vs cached=${cachedDomain || 'generic'}, ` +
                          `projects: user=[${userProjects.join(',')}] vs cached=[${cachedProjects.join(',')}], ` +
                          `time: user=${userTimePeriod} vs cached=${cachedTimePeriod}`);
              // Fall through to LLM verification (if enabled)
            }
          }
        }
      }
    }

    if (relevantAnswerID === null && searchResults.results.length > 0) {
      // LLM Verification (Tier 2): Optional fallback controlled by USE_LLM_FOR_CACHING env flag
      if (!USE_LLM_FOR_CACHING) {
        console.log("=> LLM verification disabled (USE_LLM_FOR_CACHING=false), returning cache miss");
        return null;
      }

      // Check abort before expensive LLM verification
      if (signal?.aborted) {
        console.warn("=> Skipping LLM verification due to abort signal");
        return null;
      }

      console.log("=> LLM verification enabled (USE_LLM_FOR_CACHING=true), performing semantic check...");

      const candidateQuestions = searchResults.results
        .map((r) =>
          r.score > minThresholdScore
            ? "DOC_ID: " +
              r.id +
              "\nCached Question: " +
              r.user_question +
              "\nKeywords: " +
              r.answer_keywords
            : "",
        )
        .join("\n - ");
      const verificationPrompt = `Is the "Original Question" semantically equivalent to any of the "Candidate Questions"?
      Pay close attention to the user intent, region (if available) and project name. Its not necessary to pick any question, there is negative
      reward for selecting the wrong cache question:

      Original Question: "${question}"
      Candidate Questions with DOC_ID:
      - ${candidateQuestions}

      IMPORTANT Tips:
      - Different question: Code quality is not same as code reliability
      - Different question: code bug is not same as vulnerability
      - Different question: 'Vulnerability in application' is not same as 'Code Vulnerability'

      think carefully before answering and Only return one ID of the best matching question from the candidates. Otherwise, return "-1".
      `;

      // Race LLM verification against abort signal AND timeout (10s max for verification)
      const LLM_VERIFICATION_TIMEOUT_MS = 10000;
      try {
        const llmResponse = await Promise.race([
          AgentQnA.generate(verificationPrompt),
          new Promise<never>((_, reject) => {
            // Timeout for LLM verification
            setTimeout(() => reject(new Error('LLM verification timeout (10s)')), LLM_VERIFICATION_TIMEOUT_MS);
          }),
          new Promise<never>((_, reject) => {
            // Abort signal listener
            if (signal) {
              signal.addEventListener('abort', () => reject(new Error('LLM verification aborted')));
            }
          })
        ]);

        // Verification prompt logging removed (too verbose - 100+ candidate questions)
        // console.log("=> Verification Prompt: ", verificationPrompt);
        console.log("=> Milvus Cache: LLM verification result:", llmResponse.text);

        // FIX H2: Use optional chaining for safer property access
        if (llmResponse?.text && llmResponse.text.toLowerCase() !== "-1") {
          // FIX BUG #3: Robust UUID extraction (handles verbose LLM responses)
          // Example: "The best match is DOC_ID: uuid-123" → extract "uuid-123"
          const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
          const uuidMatch = llmResponse.text.match(uuidRegex);

          if (!uuidMatch) {
            console.warn("=> LLM verification: Could not extract UUID from response:", llmResponse.text);
            // Continue without cache hit (relevantAnswerID remains null)
          } else {
            const matchedId = uuidMatch[0];
            const matchedResult = searchResults.results.find(
              (r) => r.id === matchedId,
            );
            if (matchedResult) {
              relevantAnswerID = matchedResult.user_answer as string;
              console.log("=> Relevant ID from LLM verification:", relevantAnswerID);
            } else {
              console.warn("=> LLM returned UUID not found in search results:", matchedId);
            }
          }
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        console.warn(`=> LLM verification failed: ${errorMsg}, skipping cache`);
        // Continue without cache hit (relevantAnswerID remains null)
      }
    }

    if (relevantAnswerID) {
      // Grab relevant ID from Postgress DB
      const pgResp = await this.pgClient.getRow(relevantAnswerID);
      if (pgResp) {
        // NEW: Check if cache entry is invalidated before returning
        if (process.env.FEEDBACK_CACHE_INVALIDATION_ENABLED !== 'false') {
          const isInvalidated = await this.checkCacheInvalidation(relevantAnswerID);

          if (isInvalidated) {
            console.log(`=> Cache entry ${relevantAnswerID} invalidated due to negative feedback, forcing regeneration`);

            // Log as cache miss
            await this.logCacheCheck(question, '', false, uuidv4(), relevantAnswerID);

            return null;  // Force workflow execution
          }
        }

        // Log a cache hit from LLM verification
        await this.logCacheCheck(
          question,
          pgResp.user_answer,
          true,
          uuidv4(),
          relevantAnswerID,
        );
        // Return structured object with original question for semantic match toolData lookup
        return {
          answer: pgResp.user_answer,
          originalQuestion: pgResp.user_question,
          cacheEntryId: relevantAnswerID,  // Return cache entry UUID for session linking
          embedding: embedding,  // NEW: Return embedding for feedback lookup reuse
          project_names: (currentProjectNames && currentProjectNames.length > 0) ? currentProjectNames : undefined,  // OPTIMIZATION: Reuse extracted/reused metadata
          time_period: (currentTimePeriod && currentTimePeriod !== "NA") ? currentTimePeriod : undefined,         // OPTIMIZATION: Reuse extracted/reused metadata
        };
      }
    }

    // A miss will be logged when addToCache is called.
    return null;
  }

  /**
   * Check if a cache entry has been invalidated due to negative feedback
   * @param cacheEntryId - UUID of the cache entry in user_cache table
   * @returns true if invalidated, false otherwise
   */
  private async checkCacheInvalidation(cacheEntryId: string): Promise<boolean> {
    try {
      const metadata = await this.pgClient.getCacheMetadata(cacheEntryId);

      // Check if invalidated_at field exists
      if (metadata?.invalidated_at) {
        console.log(`=> Cache entry ${cacheEntryId} was invalidated at ${new Date(metadata.invalidated_at).toISOString()}`);
        return true;
      }

      return false;
    } catch (error) {
      console.error('[MilvusClient] Error checking cache invalidation:', error);
      // Fail-open: assume valid on error (don't break cache)
      return false;
    }
  }

  public async addToCache(
    user_question: string,
    user_answer: string,
    cacheEntryId?: string,  // Optional pre-generated cache entry ID for linking with session
    signal?: AbortSignal
  ): Promise<string> {  // Return the docID used for tracking
    // Safety check: abort signal
    if (signal?.aborted) {
      throw new Error("Cache write aborted before start");
    }

    // Use provided cacheEntryId or generate new one
    const docID = cacheEntryId || uuidv4();

    // FIX: Use configured embedding timeout (default 30s, min 10s)
    const { embedding } = await this.withTimeout(
      embed({
        model: openAI.textEmbeddingModel("text-embedding-3-small"),
        value: user_question.toLocaleLowerCase(),
        abortSignal: signal,  // Propagate abort signal to embedding generation
      }),
      this.embeddingTimeout,  // Configurable timeout for OpenAI embedding API
      'OpenAI embedding (addToCache)'
    );

    // OPTIMIZATION: Use regex extraction (10-50ms) instead of LLM (300-800ms)
    // FIX: Safe dynamic import with error handling
    let metadata: { projects: string[]; time_period: string };
    try {
      const { extractMetadataFromQuestion } = await import("../utils/semantic-similarity");
      metadata = await extractMetadataFromQuestion(user_question);  // Auto-detects path with multi-path fallback
    } catch (error) {
      console.error("[MilvusClient] Failed to extract metadata in addToCache():", error);
      // Fallback to empty metadata
      metadata = { projects: [], time_period: "NA" };
    }

    // FIX: Validate and sanitize projects array before storage
    const sanitizeProjects = (projects: string[]): string[] => {
      if (!Array.isArray(projects)) {
        console.warn(`[MilvusClient] Invalid projects type (expected array): ${typeof projects}`);
        return [];
      }
      return projects
        .filter(p => typeof p === 'string' && p.length > 0 && p.length < 200)  // Validate type and length
        .slice(0, 10);  // Limit to 10 projects max to prevent storage bloat
    };

    // FIX: Validate time_period (max 50 chars)
    const sanitizeTimePeriod = (timePeriod: string): string => {
      if (typeof timePeriod !== 'string' || timePeriod.length === 0) {
        return "NA";
      }
      return timePeriod.length < 50 ? timePeriod : timePeriod.substring(0, 50);
    };

    const sanitizedProjects = sanitizeProjects(metadata.projects);
    const sanitizedTimePeriod = sanitizeTimePeriod(metadata.time_period);

    console.log(`=> Extracted metadata: projects=${JSON.stringify(sanitizedProjects)}, time=${sanitizedTimePeriod}`);

    const ts_epoch_created = Math.floor(Date.now() / 1000);
    // Keep TTL at 3 hours for fresh data (semantic search for live metrics)
    const ts_epoch_expiry = ts_epoch_created + 3 * 60 * 60; // 3 hours

    // Log a cache miss before adding the new entry
    await this.logCacheCheck(
      user_question,
      user_answer,
      false,
      docID,
      null,
      ts_epoch_expiry,
    );
    console.log("=> DOC ID is: ", docID);

    // BACKWARD COMPATIBILITY: Check which fields exist in schema before insert
    await this.checkSchemaFields();

    // Build data object dynamically based on schema (only include fields that exist)
    const dataEntry: any = {
      id: docID,
      question_vector: embedding,
      user_question: user_question,
      user_answer: docID,
      ts_epoch_created: ts_epoch_created,
      ts_epoch_expiry: ts_epoch_expiry,
    };

    // Conditionally add new fields only if they exist in schema
    if (this.hasProjectsField) {
      dataEntry.projects = JSON.stringify(sanitizedProjects);
      console.log(`=> Including projects field in insert (schema has field)`);
    } else {
      console.log(`=> Skipping projects field (schema missing field - backward compatible mode)`);
    }

    if (this.hasTimePeriodField) {
      dataEntry.time_period = sanitizedTimePeriod;
      console.log(`=> Including time_period field in insert (schema has field)`);
    } else {
      console.log(`=> Skipping time_period field (schema missing field - backward compatible mode)`);
    }

    const data = [dataEntry];

    try {
      // FIX: Use configured insert timeout (default 60s, min 60s)
      await this.withTimeout(
        this.client.insert({
          collection_name: process.env.MILVUS_COLLECTION_NAME as string,
          data: data,
        }),
        this.insertTimeout,  // Configurable timeout for Milvus insert operation
        'Milvus insert'
      );
      console.log(`=> Successfully added ${data.length} chunks to Milvus`);

      // FIX: Flush to make data immediately searchable
      // Without flush, data remains in write buffer and is not searchable by subsequent queries
      // This causes cache misses on identical queries that arrive immediately after insert
      const flushStart = Date.now();
      try {
        await this.withTimeout(
          this.client.flushSync({
            collection_names: [process.env.MILVUS_COLLECTION_NAME as string],
          }),
          5000,  // 5s timeout for flush operation
          'Milvus flush'
        );
        const flushDuration = Date.now() - flushStart;
        console.log(`=> Flushed collection ${process.env.MILVUS_COLLECTION_NAME} in ${flushDuration}ms, data now searchable`);
      } catch (flushErr) {
        // Graceful degradation: If flush fails, data will eventually be searchable after auto-flush
        const flushDuration = Date.now() - flushStart;
        console.warn(`=> Flush failed after ${flushDuration}ms (data will be available after auto-flush):`, flushErr);
        // Don't throw - allow cache write to succeed even if flush fails
      }
    } catch (err) {
      console.log(err);
    }

    // Return the docID for session linking
    return docID;
  }

  public async logCacheCheck(
    user_question: string,
    user_answer: string,
    cache_used: boolean,
    question_id: string,
    answer_id: string | null,
    ts_epoch_expiry?: number,
  ) {
    const ts_epoch_created = Math.floor(Date.now() / 1000);

    try {
      await this.pgClient.addData({
        id: question_id,
        user_question: user_question,
        user_answer: user_answer,
        cache_used: cache_used ? 1 : 0,
        ts_epoch_created: ts_epoch_created,
        ts_epoch_expired:
          ts_epoch_expiry || ts_epoch_created + this.hoursToExpire * 60 * 60,
        ts_last_used: ts_epoch_created,
        dt_created: new Date(ts_epoch_created * 1000).toISOString(),
        dt_last_used: new Date(ts_epoch_created * 1000).toISOString(),
        cache_answer_id_used: answer_id,
      });
      console.log(
        `=> Logged cache check: question_id=${question_id}, cache_used=${cache_used}`,
      );
    } catch (err) {
      console.error("Failed to log cache check:", err);
    }
  }

  /**
   * Reconnect to Milvus after connection loss
   * Used by HealthMonitor for auto-repair
   *
   * @returns true if reconnection successful, false otherwise
   */
  public async reconnect(): Promise<boolean> {
    try {
      console.log("[MilvusClient] Attempting to reconnect to Milvus...");

      // Close old connection if exists
      if (this.client) {
        try {
          await this.client.closeConnection();
          console.log("[MilvusClient] Closed old Milvus connection");
        } catch (err) {
          console.warn("[MilvusClient] Failed to close old Milvus connection (may already be closed):", err);
        }
      }

      // Create new client with same configuration
      this.client = new MilvusNodeClient({
        address: this.address,
        username: this.username,
        password: this.password,
        logLevel: 'info',
        timeout: this.searchTimeout
      });

      // Verify connection by awaiting connectPromise
      await this.client.connectPromise;

      console.log("[MilvusClient] ✅ Successfully reconnected to Milvus");
      return true;
    } catch (error) {
      console.error("[MilvusClient] ❌ Reconnection failed:", error instanceof Error ? error.message : String(error));
      return false;
    }
  }
}
