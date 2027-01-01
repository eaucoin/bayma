import { JSON_CHECKPOINT_CODEC, type RuntimeAdapter } from "@bayma/engine";
import { rustDoctor, writeRustExecFile } from "./exec.ts";
import { rustModelProfile } from "./profile.ts";
import { createRustTransport, RUST_CHECKPOINT_CODEC } from "./transport.ts";

export const rustAdapter: RuntimeAdapter = {
  runtimeId: "rust",
  displayName: "Rust",
  checkpointCodecs: [JSON_CHECKPOINT_CODEC, RUST_CHECKPOINT_CODEC],
  modelProfile: rustModelProfile,
  createTransport: createRustTransport,
  prepareExec: writeRustExecFile,
  doctor: rustDoctor,
};

export {
  CARGO_SEED_ID,
  createRustTransport,
  seedCargoHome,
} from "./transport.ts";
