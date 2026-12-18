import type { NativeContext, CodexEnvironment } from "./native.js";
import type { NativeStart, PermissionMode } from "../sdk/protocol.js";
import { GatewayError } from "../security/guard.js";

type RecordValue = Record<string, unknown>;
export interface AppServerSession {
  call(method: "thread/start" | "turn/start" | "turn/interrupt" | "environment/status",
    params: RecordValue): Promise<RecordValue>;
  events: AsyncIterable<{ id?: string | number; method: string; params: RecordValue }>;
  answer(id: string | number, value: RecordValue): Promise<void>;
}
function changed(): never { throw new GatewayError(409, "BINDING_CHANGED", "Native environment changed."); }
function object(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) changed();
  return value as RecordValue;
}
function text(value: unknown) {
  if (typeof value !== "string" || !value) changed();
  return value;
}

export async function prepareCodexThread(session: AppServerSession, input: NativeStart, signal: AbortSignal,
    env: CodexEnvironment, mode: PermissionMode) {
  const roots = [env.cwd], environments = [env];
  const approvalPolicy = mode === "auto" ? "never" : "on-request";
  const ready = async () => {
    signal.throwIfAborted();
    if ((await session.call("environment/status", { environmentId: env.environmentId })).status !== "ready") changed();
    signal.throwIfAborted();
  };
  await ready();
  const thread = await session.call("thread/start", { environments, runtimeWorkspaceRoots: roots,
    cwd: env.cwd, sandbox: mode === "plan" ? "read-only" : "workspace-write", approvalPolicy,
    model: input.model, developerInstructions: input.systemPrompt, ephemeral: true });
  const sandbox = object(thread.sandbox);
  if (thread.cwd !== env.cwd ||
      !Array.isArray(thread.runtimeWorkspaceRoots) || thread.runtimeWorkspaceRoots.length !== 1 ||
      thread.runtimeWorkspaceRoots[0] !== env.cwd) changed();
  if (thread.approvalPolicy !== approvalPolicy || sandbox.networkAccess !== false ||
      (mode === "plan" ? sandbox.type !== "readOnly" : sandbox.type !== "workspaceWrite" ||
        sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true ||
        !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some(r => r !== env.cwd)))
    throw new GatewayError(409, "CAPABILITY_UNAVAILABLE", "The thread did not confirm the requested permission mode.");
  const threadId = text(object(thread.thread).id);
  await ready();
  return { threadId, environments, roots, approvalPolicy, sandbox };
}

export async function codexTurn(session: AppServerSession, input: NativeStart, context: NativeContext,
    env: CodexEnvironment, mode: PermissionMode) {
  const { signal, emit, ask } = context;
  const { threadId, environments, roots, approvalPolicy, sandbox } = await prepareCodexThread(session, input, signal, env, mode);
  signal.throwIfAborted();
  const turn = await session.call("turn/start", { threadId, environments, runtimeWorkspaceRoots: roots,
    input: [{ type: "text", text: text(input.message), text_elements: [] }], effort: input.effort,
    approvalPolicy, sandboxPolicy: sandbox });
  const turnId = text(object(turn.turn).id);
  const interrupt = () => { void session.call("turn/interrupt", { threadId, turnId }).catch(() => {}); };
  signal.addEventListener("abort", interrupt, { once: true });
  try {
    if (signal.aborted) { interrupt(); signal.throwIfAborted(); }
    emit({ type: "started", runId: "", cli: "codex", sessionId: threadId });
    let success = true;
    for await (const { id, method, params: p } of session.events) {
      signal.throwIfAborted();
      // Global service notifications can include a null environmentId. Only
      // turn-related data and server requests take part in the binding check.
      if (id === undefined && !["turn/completed", "item/agentMessage/delta", "item/reasoning/summaryTextDelta",
        "item/started", "item/completed", "thread/tokenUsage/updated", "error"].includes(method)) continue;
      if (p.threadId !== undefined && p.threadId !== threadId || p.turnId !== undefined && p.turnId !== turnId ||
          p.environmentId !== undefined && p.environmentId !== env.environmentId) changed();
      if (id !== undefined) {
        if (p.threadId !== threadId || p.turnId !== turnId) changed();
        if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
          if (p.grantRoot || p.additionalPermissions || p.networkApprovalContext ||
              (method.includes("commandExecution") && p.environmentId !== env.environmentId)) changed();
          const reply = await ask("approval", String(p.command ?? p.reason ?? "File change"), ["approve", "deny"]);
          const accept = "decision" in reply && reply.decision === "approve";
          if (!accept) success = false;
          await session.answer(id, { decision: accept ? "accept" : "decline" });
        } else if (method === "item/tool/requestUserInput" && Array.isArray(p.questions) && p.questions.length === 1) {
          const q = object(p.questions[0]);
          const options = Array.isArray(q.options) ? q.options.map(o => text(object(o).label)) : [];
          const reply = await ask("question", text(q.question), options);
          if (!("answers" in reply)) changed();
          await session.answer(id, { answers: { [text(q.id)]: { answers: reply.answers } } });
        } else changed();
      } else if (method === "turn/completed") {
        const result = object(p.turn);
        if (result.id !== turnId || p.threadId !== threadId) changed();
        return { success: success && result.status === "completed" && !result.error };
      } else if (method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta") {
        emit({ type: method.includes("agentMessage") ? "text_delta" : "thinking", delta: text(p.delta) });
      } else if (method === "item/started" || method === "item/completed") {
        const item = object(p.item);
        if (item.type === "commandExecution" || item.type === "fileChange") {
          const callId = text(item.id);
          if (method === "item/started") emit({ type: "tool_call", callId, name: item.type, input: item.command ?? null });
          else {
            const isError = item.status !== "completed" && item.status !== "succeeded" || !!item.exitCode;
            if (isError) success = false;
            emit({ type: "tool_result", callId, output: item.aggregatedOutput ?? null, isError });
          }
        }
      } else if (method === "thread/tokenUsage/updated") {
        const usage = object(object(p.tokenUsage).last);
        if (typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number")
          emit({ type: "usage", inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
      } else if (method === "error") success = false;
    }
    throw new GatewayError(409, "CHANNEL_LOST", "No terminal turn event.");
  } finally { signal.removeEventListener("abort", interrupt); }
}
