/** Why there is no payload to run from. */
import { Option, Schema } from "effect";

/** The payload does not hold what its manifest should say, or what it does say. */
export class PayloadInvalid extends Schema.TaggedError<PayloadInvalid>()(
  "PayloadInvalid",
  { reason: Schema.String },
) {
  override get message(): string {
    return `invalid bayma payload: ${this.reason}`;
  }
}

/** No payload is where one is to be. */
export class PayloadMissing extends Schema.TaggedError<PayloadMissing>()(
  "PayloadMissing",
  { directory: Schema.Option(Schema.String) },
) {
  override get message(): string {
    return Option.match(this.directory, {
      onNone: () =>
        "BAYMA_PAYLOAD_DIR is not set: bayma runs from its image, which names the payload it carries",
      onSome: (directory) =>
        `BAYMA_PAYLOAD_DIR holds no payload.json: ${directory}`,
    });
  }
}
