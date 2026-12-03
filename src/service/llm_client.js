/**
 * LLM Service API client.
 * Uses VITE_LLM_API_URL env variable (defaults to relative /api for proxied deployments).
 * All endpoints match the scenario-builder-llm service routes.
 */
import axios from "axios";
import keycloak from "../keycloak";
import backendApi from "./api_client";

const LLM_BASE = import.meta.env.VITE_LLM_API_URL || "/api";

const llmApi = axios.create({ baseURL: LLM_BASE });

llmApi.interceptors.request.use(async (config) => {
  if (keycloak.authenticated) {
    try {
      await keycloak.updateToken(30);
      config.headers = config.headers || {};
      config.headers.Authorization = `Bearer ${keycloak.token}`;
    } catch (_) {}
  }
  return config;
});

/** Convert BackEnd scenario (scenario_name + context[]) → LLM format (scenario_title + incidents[]) */
export function toLLMScenario(backendScenario) {
  return {
    scenario_title: backendScenario.scenario_name,
    incidents: backendScenario.context || [],
  };
}

// ── Exercise runs ──────────────────────────────────────────────────────────
// Grading, the next step and the debrief go through the backend: it holds the
// scenario's expected actions (the browser never receives them) and stores each
// phase's grade on the run, so submitting reuses those grades.
const BACKEND_BASE = "/api";
const runPath = (assignmentId) =>
  `/v1/assignment/trainee/${encodeURIComponent(assignmentId)}`;

/**
 * Grade one phase of a run on the server. A phase already graded returns its stored grade.
 * @returns { score (0-100), level, feedback, matched_actions, missed_actions, user_action }
 */
export async function gradeStep({ assignmentId, incidentIndex, userAction }) {
  const { data } = await backendApi.post(
    `${runPath(assignmentId)}/grade_step`,
    { incident_index: incidentIndex, user_action: userAction },
    { timeout: 180000 },
  );
  return data;
}

async function authHeaders() {
  const headers = { "Content-Type": "application/json" };
  if (keycloak.authenticated) {
    try {
      await keycloak.updateToken(30);
      headers.Authorization = `Bearer ${keycloak.token}`;
    } catch (_) {}
  }
  return headers;
}

/**
 * Same grade as gradeStep, but calls onFeedback with the text as the model writes it.
 * Falls back to the non-streaming call if the stream fails.
 */
export async function gradeStepStream({ assignmentId, incidentIndex, userAction, onFeedback }) {
  try {
    const response = await fetch(`${BACKEND_BASE}${runPath(assignmentId)}/grade_step_stream`, {
      method: "POST",
      headers: await authHeaders(),
      body: JSON.stringify({ incident_index: incidentIndex, user_action: userAction }),
    });
    if (!response.ok || !response.body) {
      throw new Error(`grade stream HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let grade = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() || "";
      for (const chunk of chunks) {
        const line = chunk.split("\n").find((item) => item.startsWith("data: "));
        if (!line) continue;
        const message = JSON.parse(line.slice(6));
        if (message.error) throw new Error(message.error);
        if (typeof message.feedback === "string") onFeedback?.(message.feedback);
        // the backend already reports the score on a 0-100 scale
        if (message.done && message.grade) grade = message.grade;
      }
    }
    if (!grade) throw new Error("grade stream ended without a result");
    return grade;
  } catch (error) {
    console.warn("grade stream failed, using full response", error);
    return gradeStep({ assignmentId, incidentIndex, userAction });
  }
}

/**
 * Get the next incident index + optional adapted inject + predictions for a run.
 * @returns NextStepResponse fields
 */
export async function nextStep({
  assignmentId,
  currentIncidentIndex,
  visited,
  userAction,
  historySummary = "",
  adaptInject = true,
  includeExploitPath = false,
}) {
  const { data } = await backendApi.post(
    `${runPath(assignmentId)}/next_step`,
    {
      current_incident_index: currentIncidentIndex,
      visited_incident_indices: visited,
      user_action: userAction,
      history_summary: historySummary,
      adapt_inject: adaptInject,
      include_exploit_path: includeExploitPath,
    },
    { timeout: 180000 },
  );
  return data;
}

/**
 * Build the final attack-chain analysis shown in the debrief dashboard.
 * This is intentionally separate from nextStep so exercise latency stays low.
 */
export async function exploitPath({ scenario, useRag = false }) {
  const { data } = await llmApi.post(
    "/v1/exploit_path",
    { scenario, use_rag: useRag },
    { timeout: 300000 },
  );
  return data;
}

/**
 * Generate an end-of-simulation debrief report.
 * @returns { overall_score, overall_level, summary, strengths, gaps, recommendations }
 */
/** Load the model if Ollama has unloaded it. Returns immediately; the load continues on the server. */
export function wakeModel() {
  return llmApi.post("/v1/warmup", {}, { timeout: 15000 }).catch((error) => {
    console.warn("model warmup failed", error);
  });
}

/**
 * Generate the end-of-run debrief from the grades the backend stored for the run.
 * @returns { overall_score, overall_level, summary, strengths, gaps, recommendations }
 */
export async function debrief({ assignmentId }) {
  const { data } = await backendApi.post(`${runPath(assignmentId)}/debrief`, null, {
    timeout: 180000,
  });
  return data;
}
