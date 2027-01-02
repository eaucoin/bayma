import {
  context,
  type Context as OtelContext,
  SpanKind,
  type Span as OtelSpan,
  trace,
  TraceFlags,
} from "@opentelemetry/api";
import { Cause, Context, Exit, Option, Tracer } from "effect";
import { markFailed, startSpan } from "./record.ts";

// What is written in Effect is traced through OpenTelemetry's API, as the rest
// of bayma is, so that each is a span of the other's trace.

const KINDS = {
  internal: SpanKind.INTERNAL,
  server: SpanKind.SERVER,
  client: SpanKind.CLIENT,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
} as const;

/** The context a span of Effect's is, for one that is no span of its own here. */
const contexts = new WeakMap<object, OtelContext>();

function contextOf(span: Tracer.AnySpan): OtelContext {
  return (
    contexts.get(span) ??
    trace.setSpanContext(context.active(), {
      traceId: span.traceId,
      spanId: span.spanId,
      traceFlags: span.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
    })
  );
}

const nanosAsTime = (nanos: bigint): [number, number] => [
  Number(nanos / 1_000_000_000n),
  Number(nanos % 1_000_000_000n),
];

class Traced implements Tracer.Span {
  readonly _tag = "Span";
  readonly name: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Context.Context<never>;
  readonly links: ReadonlyArray<Tracer.SpanLink>;
  readonly kind: Tracer.SpanKind;
  readonly attributes = new Map<string, unknown>();
  readonly spanId: string;
  readonly traceId: string;
  readonly sampled: boolean;
  status: Tracer.SpanStatus;
  private readonly span: OtelSpan;

  constructor(options: Parameters<Tracer.Tracer["span"]>[0]) {
    this.name = options.name;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = options.links;
    this.kind = options.kind;
    this.status = { _tag: "Started", startTime: options.startTime };
    const parent = Option.getOrUndefined(options.parent);
    this.span = startSpan(
      options.name,
      {},
      parent === undefined ? undefined : contextOf(parent),
      KINDS[options.kind],
    );
    const { spanId, traceId, traceFlags } = this.span.spanContext();
    this.spanId = spanId;
    this.traceId = traceId;
    this.sampled = (traceFlags & TraceFlags.SAMPLED) !== 0;
    contexts.set(
      this,
      trace.setSpan(
        parent === undefined ? context.active() : contextOf(parent),
        this.span,
      ),
    );
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    this.status = {
      _tag: "Ended",
      startTime: this.status.startTime,
      endTime,
      exit,
    };
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
      markFailed(this.span, Cause.squash(exit.cause));
    this.span.end();
  }

  attribute(key: string, value: unknown): void {
    this.attributes.set(key, value);
    this.span.setAttribute(key, value as string);
  }

  event(
    name: string,
    startTime: bigint,
    attributes?: Record<string, unknown>,
  ): void {
    this.span.addEvent(
      name,
      attributes as Record<string, string>,
      nanosAsTime(startTime),
    );
  }

  addLinks(): void {}
}

/** Effect's spans, as OpenTelemetry's. */
export const tracer = Tracer.make({
  span: (options) => new Traced(options),
  context: (primitive, fiber) => {
    const span = fiber.cache.span;
    return span === undefined
      ? primitive["~effect/Effect/evaluate"](fiber)
      : context.with(contextOf(span), () =>
          primitive["~effect/Effect/evaluate"](fiber),
        );
  },
});

/** The span active now, as a parent of Effect's spans. */
export function activeParent(): Option.Option<Tracer.AnySpan> {
  const active = context.active();
  const span = trace.getSpan(active);
  if (span === undefined) return Option.none();
  const { spanId, traceId, traceFlags } = span.spanContext();
  const parent = Tracer.externalSpan({
    spanId,
    traceId,
    sampled: (traceFlags & TraceFlags.SAMPLED) !== 0,
  });
  contexts.set(parent, active);
  return Option.some(parent);
}
