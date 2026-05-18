import { openai } from "@ai-sdk/openai";
import { createVertex } from "@ai-sdk/google-vertex";
import { Agent } from "@mastra/core/agent";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import type { LanguageModel } from "ai";
import type { SupportedModel } from "../api/apiSchema";
import { PROMPT_DIRECT_QNA } from "../workflow/prompts";
import { z } from "zod/v4";
import { generateObject, generateText } from "ai";
import { DD_tracer, dd_llmobs } from "../setup";

// Validate Gemini/Vertex AI credentials — all three fields must be non-empty and non-placeholder
const _geminiProjectId = process.env.GEMINI_PROJECT_ID || process.env.GEMINI_PORJECTID;
const _geminiEmail = process.env.GEMINI_CLIENT_EMAIL;
const _geminiKey = process.env.GEMINI_API_KEY;
export const isGeminiConfigured =
  !!_geminiProjectId && _geminiProjectId !== "abc" &&
  !!_geminiEmail && _geminiEmail !== "abc" &&
  !!_geminiKey && _geminiKey !== "abc" && _geminiKey.includes("-----BEGIN");

export const geminiModel = createVertex({
  project: _geminiProjectId,
  location: "us-central1",
  googleAuthOptions: {
    credentials: {
      client_email: _geminiEmail,
      private_key: _geminiKey,
    },
  },
});

// -- THIS IS TEST
const bedrock = createAmazonBedrock({
  region: process.env.AWS_REGION,
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
});

export const AgentTestGemini = new Agent({
  name: "AgentTestGemini",
  instructions: "You are a helpful assistant.",
  model: isGeminiConfigured ? geminiModel("gemini-2.5-pro") : openai("gpt-4.1"),
});

export const AgentTestBedrock = new Agent({
  name: "AgentTestBedrock",
  instructions: "You are a helpful assistant.",
  model: bedrock(""),
});

export const AgentQnA = new Agent({
  name: "AgentQnA",
  instructions: "You are a helpful assistant analyzing application performance and metrics data.",
  model: isGeminiConfigured ? geminiModel("gemini-2.5-flash") : openai("gpt-5.4-mini"),
});
const DEFAULT_MODEL: SupportedModel = "gemini-2.5-flash";

/**
 * Returns an model instance based on the specified model.
 *
 * @param modelName The name of the model to use. Defaults to 'gemini-2.5-flash'.
 * @returns An existing Agent instance.
 */
export const getModelForAgent = (
  modelName: SupportedModel = DEFAULT_MODEL,
): LanguageModel => {
  switch (modelName) {
    case "gpt-4.1":
      // NOTE: Multiple agents use the 'gpt-4.1' model.
      // Returning 'AgentQueryDecomposer' as the default for this model.
      // Other agents like 'AgentToolSelector' or 'AgentToolCaller' can be imported directly.
      return openai(modelName);
    case "gpt-4.1-mini":
      return openai(modelName);
    case "gpt-5.4-mini":
      return openai(modelName);
    case "gemini-2.5-pro":
      return isGeminiConfigured ? geminiModel(modelName) : openai("gpt-4.1");
    case "gemini-2.5-flash":
      return isGeminiConfigured ? geminiModel(modelName) : openai("gpt-5.4-mini");
    case "claude-sonnet-4":
      return bedrock("us.anthropic.claude-sonnet-4-20250514-v1:0");
    default:
      return isGeminiConfigured ? geminiModel(DEFAULT_MODEL) : openai("gpt-5.4-mini");
  }
};

/**
 * Returns an Agent instance based on the specified model.
 *
 * @param modelName The name of the model to use. Defaults to 'gemini-2.5-flash'.
 * @returns An existing Agent instance.
 */
const generateResponseLLM = async (
  systemPrompt: string,
  userPrompt: string,
  outputSchema?: z.ZodType<any> | null,
  modelName: SupportedModel = DEFAULT_MODEL,
): Promise<any> => {
  const agentModel = getModelForAgent(modelName);

  if (outputSchema) {
    const { object } = await generateObject({
      model: agentModel,
      schema: outputSchema,
      prompt: userPrompt,
      system: systemPrompt,
    });
    return object;
  } else {
    const { text } = await generateText({
      model: agentModel,
      system: systemPrompt,
      prompt: userPrompt,
    });

    return text;
  }
};

// Wrap the function to trace it (lazy initialization to prevent circular dependency)
// Use a getter to defer accessing dd_llmobs until runtime
export const tracedUserQuesHandler = (() => {
  let _wrapped: typeof generateResponseLLM | null = null;
  return async (...args: Parameters<typeof generateResponseLLM>) => {
    if (!_wrapped) {
      try {
        _wrapped = dd_llmobs && typeof dd_llmobs.wrap === 'function'
          ? dd_llmobs.wrap({ kind: "llm", name: "invokeLLM" }, generateResponseLLM)
          : generateResponseLLM;
      } catch (e) {
        console.warn('[agents] dd_llmobs not available, using unwrapped function');
        _wrapped = generateResponseLLM;
      }
    }
    return _wrapped(...args);
  };
})();

/**
 * Returns an Agent instance based on the specified model.
 *
 * @param modelName The name of the model to use. Defaults to 'gemini-2.5-flash'.
 * @returns An existing Agent instance.
 */
export const getGreetingsAgent = (
  modelName: SupportedModel = DEFAULT_MODEL,
): Agent => {
  const agentModel = getModelForAgent(modelName);

  return new Agent({
    name: "AgentQnAGreetings",
    instructions: PROMPT_DIRECT_QNA,
    model: agentModel,
  });
};

/**
 * Returns an Agent instance based on the specified model.
 *
 * @param modelName The name of the model to use. Defaults to 'gemini-2.5-flash'.
 * @returns An existing Agent instance.
 */
export const getQnAAgent = (
  modelName: SupportedModel = DEFAULT_MODEL,
): Agent => {
  const agentModel = getModelForAgent(modelName);

  return new Agent({
    name: "AgentQnA",
    instructions: "You are a helpful assistant analyzing application performance and metrics data.",
    model: agentModel,
  });
};

/**
 * Returns an Agent instance based on the specified model.
 *
 * @param modelName The name of the model to use. Defaults to 'gemini-2.5-flash'.
 * @returns An existing Agent instance.
 */
export const getQuesClassifierAgent = (
  modelName: SupportedModel = DEFAULT_MODEL,
): Agent => {
  const agentModel = getModelForAgent(modelName);

  return new Agent({
    name: "AgentNodeQuesClassifier",
    instructions:
      "You are an agent that classifies user questions into categories.",
    model: agentModel,
  });
};

/**
 * Returns an Agent instance based on the specified model.
 *
 * @param modelName The name of the model to use. Defaults to 'gemini-2.5-flash'.
 * @returns An existing Agent instance.
 */
export const getQueryDecomposerAgent = (
  modelName: SupportedModel = DEFAULT_MODEL,
): Agent => {
  const agentModel = getModelForAgent(modelName);

  return new Agent({
    name: "AgentQueryDecomposer",
    instructions:
      "Your task is to help decompose user queries into sub-queries that can be answered using specific tools or services.",
    model: agentModel,
  });
};
