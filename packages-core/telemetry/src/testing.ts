/** A collector to export to, in a test, and what it is sent. */
import { Effect, Predicate, Schema, type Scope } from "effect";

/** An export, as it came. */
export interface Received {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
}

export interface FakeCollector {
  readonly url: string;
  /** What came, the first first. */
  readonly received: ReadonlyArray<Received>;
  /** What came at `path` in JSON, with each list of attributes as what it says. */
  readonly sent: (path: string) => ReadonlyArray<Schema.Json>;
  /** Has every export answered with `status` from now on. */
  readonly answerWith: (
    status: number,
    headers?: Readonly<Record<string, string>>,
  ) => void;
  /** Has no export answered from now on. */
  readonly hang: () => void;
}

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const isObject = (
  json: Schema.Json | undefined,
): json is { readonly [key: string]: Schema.Json } =>
  Predicate.isObject(json) && !Array.isArray(json);

/** What one of OTLP's values says. */
const valueOf = (value: Schema.Json | undefined): Schema.Json => {
  const [[kind, said] = ["", null]] = isObject(value)
    ? Object.entries(value)
    : [];
  return kind === "arrayValue" &&
    isObject(said) &&
    Array.isArray(said["values"])
    ? said["values"].map(valueOf)
    : said;
};

const plain = (json: Schema.Json): Schema.Json => {
  if (Array.isArray(json)) {
    return json.map(plain);
  }
  return isObject(json)
    ? Object.fromEntries(
        Object.entries(json).map(([key, value]) => {
          if (key === "attributes" && Array.isArray(value)) {
            return [
              key,
              Object.fromEntries(
                value.flatMap((each: Schema.Json) =>
                  isObject(each) && typeof each["key"] === "string"
                    ? [[each["key"], valueOf(each["value"])]]
                    : [],
                ),
              ),
            ];
          }
          return [key, plain(value)];
        }),
      )
    : json;
};

const taken = (): Promise<Response> | Response => new Response();

export const fakeCollector: Effect.Effect<FakeCollector, never, Scope.Scope> =
  Effect.gen(function* () {
    const received: Array<Received> = [];
    let answer = taken;
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: async (request) => {
            received.push({
              path: new URL(request.url).pathname,
              headers: request.headers.toJSON(),
              body: await request.bytes(),
            });
            return answer();
          },
        }),
      ),
      (running) => Effect.promise(() => running.stop(true)),
    );
    return {
      url: `http://127.0.0.1:${server.port}`,
      received,
      sent: (path) =>
        received.flatMap((each) =>
          each.path === path
            ? [plain(decodeJson(new TextDecoder().decode(each.body)))]
            : [],
        ),
      answerWith: (status, headers = {}) => {
        answer = () => new Response("", { status, headers });
      },
      hang: () => {
        answer = () => Promise.withResolvers<Response>().promise;
      },
    };
  });
