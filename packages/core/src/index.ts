// Public surface of @bayma/engine.
//
// The server entrypoints and the test suite import from
// here only. Modules not re-exported (mcp/tools, mcp/resources, mcp/shutdown)
// are implementation details of the MCP surface.

// Engine: its languages, one state directory, one session manager.
export { createEngine, type Engine, type EngineConfig } from "./engine.ts";
export { runCli, parseRuntimeMemoryBudget } from "./cli.ts";
export { parseCliOptions } from "./cli-options.ts";
export {
  runDoctor,
  doctorSuccessOutput,
  assertDoctorProcessResult,
  DOCTOR_RESULT_SCHEMA_VERSION,
  type DoctorOptions,
} from "./doctor.ts";
export { BAYMA_VERSION } from "@bayma/core/version";
export {
  aggregateFailure,
  describeFailure,
  failureDetail,
} from "@bayma/core/failure";
export { removeTree, removeTreeAsync } from "./remove-tree.ts";
export { createOpaqueId } from "./ids.ts";

// Sessions: model, manager, persistence.
export * from "./session/model.ts";
export * from "./session/exec-types.ts";
export * from "./session/events.ts";
export {
  DEFAULT_RUNTIME_MEMORY_BUDGET_BYTES,
  RUNTIME_ENDS_APART_MS,
  ServerStopping,
  SessionManager,
  validateSessionManagerOptions,
  type SessionCreatePolicy,
  type RuntimeMemoryBudget,
  type SessionManagerOptions,
} from "./session/session-manager.ts";

// What runtimes are run from, and saved whole with.
export * from "./runtime/id.ts";
export * from "./runtime/platform.ts";
export * from "./runtime/toolbelt.ts";
export * from "./runtime/payload-environment.ts";
export * from "./runtime/process-snapshots.ts";
export * from "./runtime/memory-kills.ts";
export * from "./paths.ts";
export * from "./sandbox.ts";

// MCP: serving, snapshots, resource URIs.
export { serveMcpStdio, type McpStdioConfig } from "./mcp/stdio.ts";
export { serveMcpHttp, type McpHttpConfig } from "./mcp/http.ts";
export * from "./mcp/sandbox-hook.ts";
export * from "./mcp/sandbox-hook-client.ts";
export * from "./mcp/held-stop.ts";
export {
  createMcpApplication,
  type McpApplication,
} from "./mcp/application.ts";
export { SubscribedResourceUpdatePublisher } from "./mcp/events.ts";
export { createModelSurface, type ModelSurface } from "./mcp/model-surface.ts";
export * from "./mcp/exec-snapshot.ts";
export * from "./mcp/truncate.ts";
export * from "./mcp/uris.ts";
