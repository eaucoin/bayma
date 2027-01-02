import { layer, Payload, PayloadInvalid } from "@bayma/payload";
import { Context, Effect, Layer, Option, Scope } from "effect";
import { run } from "../effect.ts";

let applied: Payload["Service"] | undefined;

const unresolved = Effect.fail(
  new PayloadInvalid({ reason: "none is resolved" }),
);

const none = Payload.of({
  directory: "",
  environment: {},
  digest: () => Option.none(),
  supplied: () => unresolved,
});

/**
 * Put the payload's environment into this process, for what runs in it to
 * inherit, and have its languages run from that payload.
 */
export async function applyPayloadEnvironment(
  directory: string,
): Promise<void> {
  // It lasts as long as the process.
  const payload = Context.get(
    await run(
      Layer.buildWithScope(
        layer(directory, { ...process.env }),
        Scope.makeUnsafe(),
      ),
    ),
    Payload,
  );
  for (const name of Object.keys(process.env)) {
    if (!(name in payload.environment)) delete process.env[name];
  }
  Object.assign(process.env, payload.environment);
  applied = payload;
}

/** The payload this process put its environment from, if it did. */
export function appliedPayload(): Payload["Service"] {
  return applied ?? none;
}
