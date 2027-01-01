// What bayma ships carries the telemetry it exports with
// (packages/core/src/telemetry) and no more: nothing of its development's,
// and none of the OpenTelemetry it leaves out, the Node SDK and gRPC. The
// build proves it of the program it compiled.

/** What must not ship, as a module's path names it. */
const UNSHIPPED = [
  ["tooling/src/", "development tooling"],
  ["@opentelemetry/sdk-node/", "OpenTelemetry's Node SDK"],
  ["@grpc/", "gRPC"],
] as const;

/** Throws if `modules`, those of a program, are any bayma must not ship. */
export function assertShipsOwnTelemetry(modules: readonly string[]): void {
  for (const [marker, what] of UNSHIPPED) {
    const module = modules.find((each) => each.includes(marker));
    if (module !== undefined)
      throw new Error(`${module} is ${what}, which bayma must not ship`);
  }
}
