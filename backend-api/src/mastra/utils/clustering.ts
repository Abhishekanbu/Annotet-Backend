/**
 * Question Clustering Utility
 *
 * Groups semantically similar negative feedback questions for analytics.
 * Uses word-based similarity matching (no expensive embeddings).
 * Integrates with projectMapping.json for accurate project name detection.
 *
 * Use Cases:
 * - /v1/feedback/bad-reviews: Cluster negative feedback for pattern analysis
 * - /v1/feedback/quality-metrics: Identify recurring problem areas
 */

import { pgSessionClient } from "../setup";
import {
  calculateCombinedSimilarity,
  initializeSemanticSimilarity,
  extractProjectNamesFromText,
  getCanonicalProjectName,
} from "./semantic-similarity";
import { v4 as uuidv4 } from "uuid";

// ============================================================================
// TYPES
// ============================================================================

export interface QuestionCluster {
  cluster_id: string;
  representative_question: string;
  similar_questions: string[];
  question_count: number;
  feedback_texts: string[];
  first_reported: Date;
  last_reported: Date;
  /** Project names mentioned in this cluster (canonical form from projectMapping.json) */
  affected_projects: string[];
}

export interface ClusteringResult {
  clusters: QuestionCluster[];
  total_questions: number;
  unclustered_count: number;
}

interface NegativeFeedbackRecord {
  id: string;
  question: string;
  answer: string;
  feedback_text: string | null;
  created_at: Date;
  user_email: string;
  project_names?: string[];  // OPTIMIZATION: Reuse cached project names from chat request
  time_period?: string;       // OPTIMIZATION: Reuse cached time period from chat request
}

// ============================================================================
// CLUSTERING CONFIGURATION
// ============================================================================

/**
 * Default similarity threshold for clustering
 * Lower = more aggressive clustering (more questions grouped together)
 * Higher = stricter clustering (fewer, more similar clusters)
 *
 * Recommended: 0.4-0.6 for question clustering
 */
const DEFAULT_SIMILARITY_THRESHOLD = 0.5;

/**
 * Maximum cluster size to prevent single giant cluster
 */
const MAX_CLUSTER_SIZE = 50;

// ============================================================================
// MAIN CLUSTERING FUNCTION
// ============================================================================

/**
 * Cluster bad reviews by semantic similarity
 *
 * Algorithm: Greedy clustering
 * 1. Fetch all negative feedback from database
 * 2. For each unassigned question, find similar questions
 * 3. Group similar questions into clusters
 * 4. Sort clusters by size (largest first)
 *
 * @param days - Time window in days (default: 30)
 * @param similarityThreshold - Minimum similarity score (0-1, default: 0.5)
 * @returns Clustering result with clusters and statistics
 */
export async function clusterBadReviews(
  days: number = 30,
  similarityThreshold: number = DEFAULT_SIMILARITY_THRESHOLD
): Promise<ClusteringResult> {
  try {
    // 0. Initialize semantic similarity (loads project mapping)
    await initializeSemanticSimilarity();

    // 1. Fetch all negative feedback
    const badReviews = await pgSessionClient.getNegativeFeedback(days);

    if (badReviews.length === 0) {
      return {
        clusters: [],
        total_questions: 0,
        unclustered_count: 0
      };
    }

    console.log(`[Clustering] Processing ${badReviews.length} negative reviews (threshold: ${similarityThreshold})`);

    // 2. Build clusters using greedy algorithm
    const clusters = buildClusters(badReviews, similarityThreshold);

    // 3. Calculate unclustered count (questions not in any cluster)
    const clusteredCount = clusters.reduce((sum, c) => sum + c.question_count, 0);
    const unclusteredCount = badReviews.length - clusteredCount;

    console.log(`[Clustering] Created ${clusters.length} clusters, ${unclusteredCount} unclustered`);

    return {
      clusters,
      total_questions: badReviews.length,
      unclustered_count: unclusteredCount
    };

  } catch (error) {
    console.error('[Clustering] Error clustering bad reviews:', error);
    throw error;
  }
}

// ============================================================================
// CLUSTERING ALGORITHM
// ============================================================================

/**
 * Build clusters using greedy algorithm
 *
 * For each unassigned question:
 * 1. Mark as cluster representative
 * 2. Find all similar unassigned questions
 * 3. Add them to cluster
 * 4. Mark all as assigned
 *
 * @param reviews - Array of negative feedback records
 * @param threshold - Similarity threshold (0-1)
 * @returns Array of clusters sorted by size (largest first)
 */
function buildClusters(
  reviews: NegativeFeedbackRecord[],
  threshold: number
): QuestionCluster[] {
  const clusters: QuestionCluster[] = [];
  const used = new Set<string>();

  for (const review of reviews) {
    // Skip if already assigned to a cluster
    if (used.has(review.id)) continue;

    // Find similar questions that haven't been assigned yet
    const similarReviews = reviews.filter(r => {
      if (r.id === review.id || used.has(r.id)) return false;

      const similarity = calculateCombinedSimilarity(review.question, r.question);
      return similarity.score >= threshold;
    });

    // Only create cluster if there are similar questions
    // (single-question "clusters" are counted as unclustered)
    if (similarReviews.length > 0) {
      const allReviews = [review, ...similarReviews].slice(0, MAX_CLUSTER_SIZE);

      // OPTIMIZATION: Collect project names from cached metadata (or fallback to extraction)
      const projectNamesSet = new Set<string>();
      for (const r of allReviews) {
        // Prefer cached project_names from metadata (avoids redundant extraction)
        const projects = r.project_names && r.project_names.length > 0
          ? r.project_names
          : extractProjectNamesFromText(r.question);  // Fallback for old records without metadata
        projects.forEach(p => projectNamesSet.add(p));
      }

      const cluster: QuestionCluster = {
        cluster_id: uuidv4(),
        representative_question: review.question,
        similar_questions: similarReviews.map(r => r.question),
        question_count: allReviews.length,
        feedback_texts: allReviews
          .map(r => r.feedback_text)
          .filter((text): text is string => text !== null && text.length > 0),
        first_reported: new Date(Math.min(...allReviews.map(r => r.created_at.getTime()))),
        last_reported: new Date(Math.max(...allReviews.map(r => r.created_at.getTime()))),
        affected_projects: Array.from(projectNamesSet)
      };

      clusters.push(cluster);

      // Mark all questions in this cluster as used
      allReviews.forEach(r => used.add(r.id));
    }
  }

  // Sort clusters by size (largest first)
  return clusters.sort((a, b) => b.question_count - a.question_count);
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Get top N problem areas from clusters
 * Useful for quality metrics endpoint
 *
 * @param clusters - Array of clusters
 * @param topN - Number of top clusters to return (default: 5)
 * @returns Top N clusters with simplified structure
 */
export function getTopProblemAreas(
  clusters: QuestionCluster[],
  topN: number = 5
): Array<{
  representative_question: string;
  occurrences: number;
  sample_feedback: string[];
  affected_projects: string[];
}> {
  return clusters.slice(0, topN).map(cluster => ({
    representative_question: cluster.representative_question,
    occurrences: cluster.question_count,
    sample_feedback: cluster.feedback_texts.slice(0, 3),
    affected_projects: cluster.affected_projects
  }));
}

/**
 * Calculate similarity between a new question and existing clusters
 * Useful for real-time categorization of new negative feedback
 *
 * @param question - New question to categorize
 * @param clusters - Existing clusters
 * @param threshold - Minimum similarity to consider a match (default: 0.5)
 * @returns Matching cluster or null if no match
 */
export function findMatchingCluster(
  question: string,
  clusters: QuestionCluster[],
  threshold: number = DEFAULT_SIMILARITY_THRESHOLD
): QuestionCluster | null {
  for (const cluster of clusters) {
    const similarity = calculateCombinedSimilarity(question, cluster.representative_question);
    if (similarity.score >= threshold) {
      return cluster;
    }
  }
  return null;
}
