/** What a runtime's adapter commits, and is given back. */
export type CheckpointPayloadKind =
  "json-inline" | "binary-sidecar" | "text-sidecar";

export interface CheckpointCompatibility {
  runtimeVersion?: string;
  languageVersion?: string;
  adapterVersion?: string;
  platform?: string;
  arch?: string;
}

export interface RuntimeCheckpointCommit {
  runtimeId: string;
  codecId: string;
  codecVersion: number;
  payloadKind: CheckpointPayloadKind;
  inlineJson?: unknown;
  payloadPath?: string;
  byteLength?: number;
  sha256?: string;
  compatibility?: CheckpointCompatibility;
}

export interface SessionCheckpoint {
  revision: string;
  updatedAtMs: number;
  runtimeId: string;
  codecId: string;
  codecVersion: number;
  payloadKind: CheckpointPayloadKind;
  payloadPath?: string;
  inlineJson?: unknown;
  byteLength: number;
  sha256: string;
  compatibility: CheckpointCompatibility;
}

export interface RuntimeCheckpointSnapshot {
  manifest: SessionCheckpoint;
  payloadAbsolutePath?: string;
}
