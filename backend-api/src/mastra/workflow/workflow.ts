import { createWorkflow } from "@mastra/core/workflows";
import { Workflow } from "@mastra/core/workflows";
import {
  WorkflowInputSchema,
  UserQuestClassOutputSchema,
  LatencyBreakdownPerStepSchema,
  UserQuestionTypeEnum,
} from "../schema";
import { z } from "zod/v4";
import {
  StepGreetingResponse,
  StepUserQuestionClassifier,
  StepToolCallConcurrent,
  StepGenerateResponse,
  StepFinalAggregatedResponse,
  StepCheckProjectName,
  StepUserQuestionIntent,
} from "../workflow/steps";
import { MCPClient } from "@mastra/mcp";
//import { dd_llmobs } from "../setup";

type LatencyBreakdownPerStep = z.infer<typeof LatencyBreakdownPerStepSchema>;

export class WorkflowBuilder {
  //@dd_llmobs.decorate({ kind: "agent", name: "WorkflowClass" })
  private workflow: Workflow;
  private id: string;
  private description: string;
  private inputSchema: any;
  private outputSchema: any;
  private toolsDictSimple: Record<
    string,
    { tool_name: string; tool_description: string }
  > = {};
  private toolsDictDetailed: Record<string, any> = {};
  private mcpClient: MCPClient;
  //private latencyPerStep: LatencyBreakdownPerStep = {}

  constructor({
    id,
    description,
    inputSchema,
    outputSchema,
    toolsDict,
    toolsDictDetailed,
    mcpClient,
  }: {
    id: string;
    description: string;
    inputSchema: any;
    outputSchema: any;
    toolsDict: Record<string, { tool_name: string; tool_description: string }>;
    toolsDictDetailed: Record<string, any>;
    mcpClient: MCPClient;
  }) {
    this.id = id;
    this.description = description;
    this.inputSchema = inputSchema;
    this.outputSchema = outputSchema;
    this.toolsDictSimple = toolsDict;
    this.toolsDictDetailed = toolsDictDetailed;
    this.mcpClient = mcpClient;

    this.workflow = this.createMainWorkflow();
  }

  createMainWorkflow() {
    //const toolsWorkflow = this.createToolsWorkflow();

    // Main workflow that branches based on question classification
    return createWorkflow({
      id: this.id,
      description: this.description,
      inputSchema: this.inputSchema,
      outputSchema: this.outputSchema,
    })
      .then(StepUserQuestionClassifier)
      .branch([
        [
          async ({ inputData: { classification } }) =>
            classification === "direct" || classification === "followup",
          StepGreetingResponse,
        ],
        [
          async ({ inputData: { classification } }) =>
            classification === "tools",
          this.createToolsWorkflow(),
        ],
      ])
      .map(async ({ inputData }) => {
        const stepGreetingResponse = inputData.StepGreetingResponse;
        const stepToolsWorkflow = inputData.toolsWorkflow;

        if (stepGreetingResponse) {
          return {
            finalResponse: stepGreetingResponse.finalResponse,
            latencyRecod: stepGreetingResponse.latencyRecod,
            toolDataArray: stepGreetingResponse.toolDataArray,
            userQuesType: stepGreetingResponse.userQuesType,
            chartData: stepGreetingResponse.chartData,
          };
        } else {
          return {
            finalResponse: stepToolsWorkflow.finalResponse,
            latencyRecod: stepToolsWorkflow.latencyRecod,
            toolDataArray: stepToolsWorkflow.toolDataArray,
            userQuesType: stepToolsWorkflow.userQuesType,
            chartData: stepToolsWorkflow.chartData,
          };
        }
      })
      .commit();
  }

  createToolsWorkflow() {
    // -- Parallel path 2: Tool Call Workflow
    const toolCallWorkflowMain = createWorkflow({
      id: "toolCallWorkflowMain",
      description: "Main workflow to call tools.",
      inputSchema: z.object({
        questionType: UserQuestionTypeEnum,
        question: z.string(),
        intents: z.string(),
        applicationNames: z.array(z.string()).nullable().optional(),
        _bypassUsed: z.boolean().optional(),
        _bypassDecision: z.any().optional(),
      }),
      outputSchema: z.object({
        question: z.string(),
        questionType: UserQuestionTypeEnum,
        combinedResponses: z.array(z.string()),
        combinedToolData: z.array(
          z.object({ toolName: z.string(), toolData: z.any() }),
        ),
        combinedChartData: z.any().nullable().optional(),
        queryDecomposed: z.boolean().optional(),  // Track if query was decomposed for final step optimization
      }),
    })
      .map(async ({ inputData }) => {
        const { questionType } = inputData;

        return {
          ...inputData,
          MCPClient: this.mcpClient,
          cachedTools: this.toolsDictDetailed,
        };
      })
      .then(StepToolCallConcurrent)
      // BUG FIX: Pass applicationNames from init data to StepGenerateResponse for display names
      // Also pass queryDecomposed for final step optimization (skip redundant LLM call for SQL Agent comparisons)
      .map(async ({ inputData, getInitData }) => {
        const initData = getInitData();
        return {
          ...inputData,
          applicationNames: initData.applicationNames || null,
          queryDecomposed: inputData.queryDecomposed,  // Pass through from StepToolCallConcurrent
        };
      })
      .then(StepGenerateResponse)
      .map(async ({ inputData, getInitData }) => {
        //console.log(`=> Aggregated Tool Responses Size:`, inputData.length);
        const { question, questionType } = getInitData();

        // inputData is array of { individualResponse, toolData, chartData, queryDecomposed }
        const combinedResponses = inputData.individualResponse;
        const combinedToolData = inputData.toolData;
        const combinedChartData = inputData.chartData;
        const queryDecomposed = inputData.queryDecomposed;

        return { question, questionType, combinedResponses, combinedToolData, combinedChartData, queryDecomposed };
      })
      .commit();

    // Final workflow that combines question type and tool call responses
    return (
      createWorkflow({
        id: "toolsWorkflow",
        description: "Workflow to handle tool-related queries.",
        inputSchema: UserQuestClassOutputSchema,
        outputSchema: z.object({
          finalResponse: z.string(),
          latencyRecod: LatencyBreakdownPerStepSchema,
        }),
      })
        .then(StepCheckProjectName)
        .then(StepUserQuestionIntent)
        //.then(StepUserQuestionTypeClassifier)
        .then(toolCallWorkflowMain)
        .map(async ({ inputData, getInitData }) => {
          //console.log("=> Tools Workflow Input Data:", inputData);
          const initData = getInitData();
          return {
            questionType: inputData.questionType,
            question: inputData.question,
            combinedResponses: inputData.combinedResponses,
            combinedToolData: inputData.combinedToolData,
            combinedChartData: inputData.combinedChartData,
            // ✅ FIX BUG #3: Pass msgHist to final aggregation for conversation context
            msgHist: initData.msgHist || null,
            // ✅ Pass queryDecomposed to skip redundant LLM call for SQL Agent comparisons
            queryDecomposed: inputData.queryDecomposed,
          };
        })
        .then(StepFinalAggregatedResponse)
        .commit()
    );
  }

  getWorkflow() {
    return this.workflow;
  }

  async run(inputData: any) {
    const runInstance = await this.workflow.createRunAsync();
    return await runInstance.start({ inputData });
  }
}
