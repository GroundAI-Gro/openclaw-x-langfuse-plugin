// Pure mapping helpers: translate OpenClaw diagnostic events into the shapes the
// Langfuse v5 (OpenTelemetry) SDK expects. These functions hold no state and do
// no I/O, so they can be unit-tested in isolation. The stateful nesting of
// observations into per-run traces lives in `tracer.js`.

// Langfuse OTel attribute keys (from @langfuse/core LangfuseOtelSpanAttributes).
export const TRACE_NAME = "langfuse.trace.name";
export const TRACE_SESSION_ID = "session.id";

/** Drop undefined/null values so we never send empty fields to Langfuse. */
export function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

/**
 * Write trace-level name/sessionId onto an observation's root OTel span. We set
 * these straight on the span (rather than via `propagateAttributes`, which needs
 * a global OTel context manager we deliberately don't register) so Langfuse
 * promotes them to the trace. Only meaningful on a trace's root observation.
 */
export function setTraceFields(obs, name, sessionId) {
  const span = obs?.otelSpan;
  if (!span || typeof span.setAttribute !== "function") return;
  if (name !== undefined && name !== null) span.setAttribute(TRACE_NAME, name);
  if (sessionId !== undefined && sessionId !== null) {
    span.setAttribute(TRACE_SESSION_ID, sessionId);
  }
}

// Langfuse OTel trace-tags attribute. Tags are a trace-level string array; we
// set it straight on the root span (same pattern as setTraceFields) because the
// SDK's tag propagation needs a global OTel context manager we don't register.
export const TRACE_TAGS = "langfuse.trace.tags";

// Product agents are named `product-<24hex workspaceId>-<role>`; the role may
// contain hyphens (e.g. `salesbugle-agent`) so it is captured greedily. Anything
// else (bare system names like `main`/`avepoint`, or a bare id) carries no
// embedded workspace and is treated as its own category.
const PRODUCT_AGENT_RE = /^product-([0-9a-f]{24})-(.+)$/;

/** Pull the agentId out of a sessionKey shaped `agent:<agentId>:<lane>:<channel>`. */
function agentIdFromSessionKey(sessionKey) {
  if (typeof sessionKey !== "string") return undefined;
  const parts = sessionKey.split(":");
  return parts[0] === "agent" && parts[1] ? parts[1] : undefined;
}

/**
 * Best-effort identity of the agent behind an event, parsed from `agentId`
 * (falling back to the agentId embedded in `sessionKey`). Returns null when no
 * usable agentId is present, so callers emit the trace untagged rather than
 * guess. Pure and never throws.
 */
export function parseAgentIdentity(evt) {
  const agentId = evt?.agentId ?? agentIdFromSessionKey(evt?.sessionKey);
  if (typeof agentId !== "string" || agentId.length === 0) return null;
  const m = PRODUCT_AGENT_RE.exec(agentId);
  if (m) return { agentId, workspaceId: m[1], agentRole: m[2] };
  // System/bare agent: no embedded workspace; the name is its own category.
  return { agentId, workspaceId: undefined, agentRole: agentId };
}

/**
 * Langfuse tags for a trace, derived from the event. `kind:<trigger>` is DERIVED
 * from the event's trigger/channel (heartbeat|web|main|...), never hardcoded, so
 * real agent runs aren't mislabeled as heartbeats. `category:<role>` and
 * `ws:<workspaceId>` come from the parsed agent identity. Missing pieces are
 * simply omitted; returns [] when nothing is derivable.
 */
export function traceTags(evt, identity = parseAgentIdentity(evt)) {
  const tags = [];
  const kind =
    (typeof evt?.trigger === "string" && evt.trigger) ||
    (typeof evt?.channel === "string" && evt.channel) ||
    undefined;
  if (kind) tags.push(`kind:${kind}`);
  if (identity?.agentRole) tags.push(`category:${identity.agentRole}`);
  if (identity?.workspaceId) tags.push(`ws:${identity.workspaceId}`);
  return tags;
}

/**
 * Set trace-level tags on an observation's root OTel span (best-effort). Passes
 * the string array straight through — OTel promotes it to the trace's tags. No-op
 * on an empty list or a span that can't take attributes.
 */
export function setTraceTags(obs, tags) {
  const span = obs?.otelSpan;
  if (!span || typeof span.setAttribute !== "function") return;
  if (Array.isArray(tags) && tags.length > 0) span.setAttribute(TRACE_TAGS, tags);
}

// Tool names whose work is retrieval/search — these become Langfuse `retriever`
// observations so RAG steps render distinctly from ordinary tool calls. Matched
// case-insensitively as a substring of the tool name.
const RETRIEVER_NAME_RE =
  /(search|retriev|rag\b|vector|embed|semantic|lookup|recall|knowledge|grep|memory|index|web[_-]?fetch|fetch[_-]?url|find)/i;

/**
 * Classify a tool by name into a Langfuse observation type: "retriever" for
 * retrieval/search/RAG tools, "tool" otherwise. The toolSource ("mcp", "core",
 * etc.) is not used for classification but is carried in metadata.
 */
export function classifyToolType(toolName) {
  return typeof toolName === "string" && RETRIEVER_NAME_RE.test(toolName)
    ? "retriever"
    : "tool";
}

/** Map an OpenClaw usage object to Langfuse usageDetails (snake_case keys). */
export function usageDetails(usage = {}) {
  return compact({
    input: usage.input,
    output: usage.output,
    cache_read: usage.cacheRead,
    cache_write: usage.cacheWrite,
    total: usage.total,
  });
}

/** Convert an epoch-ms timestamp to a Date, or undefined. */
export function toDate(ms) {
  return typeof ms === "number" ? new Date(ms) : undefined;
}

/** Attributes for a `generation` observation built from a model.call event. */
export function generationAttributes(evt) {
  return compact({
    model: evt.model,
    metadata: compact({
      provider: evt.provider,
      api: evt.api,
      transport: evt.transport,
      callId: evt.callId,
      runId: evt.runId,
      contextTokenBudget: evt.contextTokenBudget,
      contextWindowSource: evt.contextWindowSource,
    }),
  });
}

/** Attributes for a `tool`/`retriever` observation from a tool.execution event. */
export function toolAttributes(evt) {
  return compact({
    metadata: compact({
      toolSource: evt.toolSource,
      toolOwner: evt.toolOwner,
      toolCallId: evt.toolCallId,
      runId: evt.runId,
      paramsSummary: evt.paramsSummary,
    }),
  });
}

/** Attributes for the per-run root observation. */
export function runAttributes(evt) {
  const identity = parseAgentIdentity(evt);
  return compact({
    metadata: compact({
      runId: evt.runId,
      provider: evt.provider,
      model: evt.model,
      trigger: evt.trigger,
      channel: evt.channel,
      workspaceId: identity?.workspaceId,
      agentId: identity?.agentId,
      agentRole: identity?.agentRole,
    }),
  });
}

/** Attributes for a `context.assembled` observation. */
export function contextAttributes(evt) {
  return compact({
    metadata: compact({
      runId: evt.runId,
      messageCount: evt.messageCount,
      historyTextChars: evt.historyTextChars,
      systemPromptChars: evt.systemPromptChars,
      promptChars: evt.promptChars,
      promptImages: evt.promptImages,
      contextTokenBudget: evt.contextTokenBudget,
    }),
  });
}

/**
 * Human-readable one-line summary of a `context.assembled` event's sizes, used
 * as the observation's `output` so the row isn't blank. The event carries only
 * counts (no text), so this surfaces the numbers that are otherwise buried in
 * metadata. Returns undefined when there's nothing to summarize.
 */
export function contextSummary(evt) {
  const parts = [];
  const add = (label, v) => {
    if (typeof v === "number") parts.push(`${label}=${v}`);
  };
  add("messages", evt.messageCount);
  add("promptChars", evt.promptChars);
  add("systemPromptChars", evt.systemPromptChars);
  add("historyTextChars", evt.historyTextChars);
  add("promptImages", evt.promptImages);
  add("historyImageBlocks", evt.historyImageBlocks);
  add("tokenBudget", evt.contextTokenBudget);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Attributes for an ERROR observation (model.call.error / tool.execution.error). */
export function errorAttributes(evt) {
  return compact({
    level: "ERROR",
    statusMessage: evt.errorCategory ?? evt.failureKind ?? evt.deniedReason,
    metadata: compact({
      provider: evt.provider,
      model: evt.model,
      errorCategory: evt.errorCategory,
      errorCode: evt.errorCode,
      failureKind: evt.failureKind,
      callId: evt.callId,
      runId: evt.runId,
      toolCallId: evt.toolCallId,
    }),
  });
}
