// bayma's server, run from its source, which stalls for as many milliseconds
// as its first argument says at each SIGUSR2, in a turn of its event loop:
//
//   bun stalling-server.ts STALL_MS COMMAND...

export {};

const [stallMs] = process.argv.splice(2, 1);

process.on("SIGUSR2", () => setImmediate(() => Bun.sleepSync(Number(stallMs))));

await import("../../packages-entrypoints/server/src/main.ts");
