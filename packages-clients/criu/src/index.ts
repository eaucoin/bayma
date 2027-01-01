/**
 * Process snapshots: a session's runtime process tree dumped to disk whole with CRIU, every
 * variable, loaded library, open file, and thread of it, and restored later, by this server or
 * another one in a fresh container. They are available where bayma's image puts CRIU and bayma's PID
 * helper on PATH, with the capabilities CRIU needs; elsewhere sessions outlive the server through
 * their checkpoints alone.
 */
export * from "./criu.ts";
export * from "./ending.ts";
export * from "./pids.ts";
export * from "./snapshot.ts";
