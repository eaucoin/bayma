/**
 * What every package of bayma's may use: how a program is run, what a failure reads as, and which
 * version this is. It knows nothing of sessions, runtimes or protocols. What the server, which Node
 * runs, uses of it, it imports by itself, as a program is run on Bun.
 */
export * from "./failure.ts";
export * from "./operator.ts";
export * from "./program.ts";
export * from "./version.ts";
