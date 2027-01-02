// Which signals development exports, and how, as the environment says through
// OpenTelemetry's variables: packages-core/telemetry/src/settings.ts says which
// there are, and how bayma reads them.

export const SIGNALS = ["traces", "metrics", "logs"] as const;
export type Signal = (typeof SIGNALS)[number];

export const OTLP_PROTOCOLS = ["http/protobuf", "http/json"] as const;
export type OtlpProtocol = (typeof OTLP_PROTOCOLS)[number];

type Environment = Record<string, string | undefined>;

function setting(env: Environment, name: string): string {
  return (env[name] ?? "").trim();
}

/** Whether `signal` has somewhere to go. */
function configured(env: Environment, signal: Signal): boolean {
  const upper = signal.toUpperCase();
  const exporter = setting(env, `OTEL_${upper}_EXPORTER`);
  if (exporter !== "") return exporter !== "none";
  return (
    setting(env, "OTEL_EXPORTER_OTLP_ENDPOINT") !== "" ||
    setting(env, `OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`) !== ""
  );
}

/** The OTLP protocol `signal` goes over, or why bayma cannot export it. */
function protocol(
  env: Environment,
  signal: Signal,
): { protocol: OtlpProtocol } | { refusal: string } {
  const upper = signal.toUpperCase();
  const exporter = setting(env, `OTEL_${upper}_EXPORTER`) || "otlp";
  if (exporter !== "otlp")
    return { refusal: `${signal}: bayma has no ${exporter} exporter` };
  const chosen =
    setting(env, `OTEL_EXPORTER_OTLP_${upper}_PROTOCOL`) ||
    setting(env, "OTEL_EXPORTER_OTLP_PROTOCOL") ||
    "http/protobuf";
  return (OTLP_PROTOCOLS as readonly string[]).includes(chosen)
    ? { protocol: chosen as OtlpProtocol }
    : {
        refusal: `${signal}: bayma exports over ${OTLP_PROTOCOLS.join(" or ")}, not ${chosen}`,
      };
}

export interface SignalExport {
  signal: Signal;
  protocol: OtlpProtocol;
}

export interface TelemetryConfig {
  /** The signals exported, and over which protocol each goes. */
  exports: SignalExport[];
  /** Why each signal configured that bayma cannot export is not exported. */
  refusals: string[];
}

/**
 * Reads the configuration from `env`, and settles it there for the SDK and
 * for every process this one starts: empty variables are removed, and a
 * signal with nowhere to go, or that bayma cannot export, is set to the
 * `none` exporter.
 */
export function settleTelemetryEnvironment(env: Environment): TelemetryConfig {
  for (const name of Object.keys(env))
    if (name.startsWith("OTEL_") && setting(env, name) === "") delete env[name];
  if (setting(env, "OTEL_SDK_DISABLED").toLowerCase() === "true")
    return { exports: [], refusals: [] };
  const exports: SignalExport[] = [];
  const refusals: string[] = [];
  for (const signal of SIGNALS.filter((signal) => configured(env, signal))) {
    const chosen = protocol(env, signal);
    if ("protocol" in chosen)
      exports.push({ signal, protocol: chosen.protocol });
    else refusals.push(chosen.refusal);
  }
  if (exports.length > 0 || refusals.length > 0)
    for (const signal of SIGNALS)
      if (!exports.some((exported) => exported.signal === signal))
        env[`OTEL_${signal.toUpperCase()}_EXPORTER`] = "none";
  return { exports, refusals };
}
