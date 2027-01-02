/** A server, and the clients it is connected to. */
import { failureDetail } from "@bayma/core/failure";
import { report } from "@bayma/telemetry";
import {
  McpServer as SdkServer,
  ResourceTemplate as SdkTemplate,
  type ServerContext,
  type Transport,
} from "@modelcontextprotocol/server";
import {
  Effect,
  FiberSet,
  Latch,
  Option,
  Schema,
  type Scope,
  Tracer,
} from "effect";

import {
  type Caller,
  type Content,
  type Contents,
  type FixedResource,
  type ResourceTemplate,
  type Tool,
} from "./offers.ts";
import { type NetworkTransport, recordRequests } from "./requests.ts";

/** What a server says it is, and offers. */
export interface McpDefinition {
  readonly name: string;
  readonly version: string;
  /** What a model is told of it before it uses it. */
  readonly instructions: string;
  readonly tools: ReadonlyArray<Tool>;
  readonly resources: ReadonlyArray<FixedResource | ResourceTemplate>;
}

/** What was asked of a client did not come about, as where its connection has ended. */
export class McpFailed extends Schema.TaggedError<McpFailed>()("McpFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** A client the server is connected to. */
export interface McpClient {
  /** The addresses of the resources it is to be told the updates of. */
  readonly subscriptions: ReadonlySet<string>;
  /** Waits for the client to answer a ping, with an error or not. */
  readonly ping: Effect.Effect<void>;
  readonly tellUpdated: (uri: string) => Effect.Effect<void, McpFailed>;
  /** Tells it that there are other resources than there were. */
  readonly tellListChanged: Effect.Effect<void, McpFailed>;
  /** Waits for its connection to end. */
  readonly closed: Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export interface McpServer {
  /** Serves the client at the other end of `transport`, until it closes. */
  readonly connect: (
    transport: Transport,
    network: NetworkTransport,
  ) => Effect.Effect<McpClient, McpFailed>;
}

// An SDK timer's longest delay: a ping's own caller gives up on it.
const NO_TIMEOUT = 2_147_483_647;

const attempt = (ask: () => Promise<unknown>): Effect.Effect<void, McpFailed> =>
  Effect.asVoid(
    Effect.tryPromise({
      try: ask,
      catch: (error) => new McpFailed({ reason: failureDetail(error) }),
    }),
  );

const aboutOf = ({
  title,
  description,
  mimeType,
}: FixedResource | ResourceTemplate) =>
  mimeType === undefined
    ? { title, description }
    : { title, description, mimeType };

const contentsAt = (uri: URL) => (contents: Contents) => {
  const { mimeType } = contents;
  return {
    contents: [
      "text" in contents
        ? { uri: uri.href, mimeType, text: contents.text }
        : { uri: uri.href, mimeType, blob: contents.bytes.toBase64() },
    ],
  };
};

const contentOf = (content: Content) =>
  content.type === "text"
    ? content
    : {
        type: content.type,
        data: content.bytes.toBase64(),
        mimeType: content.mimeType,
      };

/** Runs what answers a request of a client's. */
type Answering = <A>(
  context: ServerContext,
  work: Effect.Effect<A, Error>,
) => Promise<A>;

const register = (
  server: SdkServer,
  { tools, resources }: McpDefinition,
  answering: Answering,
): void => {
  for (const offered of resources) {
    if ("uri" in offered) {
      server.registerResource(
        offered.name,
        offered.uri,
        aboutOf(offered),
        (uri, context) =>
          answering(context, Effect.map(offered.read, contentsAt(uri))),
      );
    } else {
      const { list } = offered;
      server.registerResource(
        offered.name,
        new SdkTemplate(offered.uriTemplate, {
          list:
            list === undefined
              ? undefined
              : (context) =>
                  answering(
                    context,
                    Effect.map(list, (each) => ({ resources: [...each] })),
                  ),
        }),
        aboutOf(offered),
        (uri, variables, context) =>
          answering(
            context,
            Effect.map(
              offered.read((name) => [variables[name] ?? ""].flat().join(",")),
              contentsAt(uri),
            ),
          ),
      );
    }
  }
  for (const { name, use } of tools) {
    use(({ title, description, annotations, input, output, answer }) =>
      server.registerTool(
        name,
        {
          title,
          description,
          annotations,
          inputSchema: input,
          outputSchema: output,
        },
        async (args, context) => {
          const caller: Caller = {
            sessionId: Option.fromUndefinedOr(context.sessionId),
          };
          const { content, structured } = await answering(
            context,
            answer(args, caller),
          );
          return {
            content: content.map(contentOf),
            structuredContent: { ...structured },
          };
        },
      ),
    );
  }
};

/**
 * A server of what `definition` says, for as long as its scope: a request once begun is answered as
 * far as it goes, whether or not its client is still there.
 */
export const makeMcpServer = (
  definition: McpDefinition,
): Effect.Effect<McpServer, never, Scope.Scope> =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntimePromise();
    return {
      connect: (transport, network) =>
        Effect.gen(function* () {
          const subscriptions = new Set<string>();
          const closed = yield* Latch.make();
          const requests = yield* recordRequests(transport, network);
          const sdk = new SdkServer(
            { name: definition.name, version: definition.version },
            {
              capabilities: { logging: {}, resources: { subscribe: true } },
              instructions: definition.instructions,
            },
          );
          const { server } = sdk;
          server.setRequestHandler("resources/subscribe", ({ params }) => {
            subscriptions.add(params.uri);
            return {};
          });
          server.setRequestHandler("resources/unsubscribe", ({ params }) => {
            subscriptions.delete(params.uri);
            return {};
          });
          register(sdk, definition, (context, work) =>
            run(
              Option.match(requests.spanOf(context.mcpReq.id), {
                onNone: () => work,
                onSome: (span) =>
                  Effect.provideService(work, Tracer.ParentSpan, span),
              }),
            ),
          );
          // eslint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's server has no other way to be listened to
          server.onclose = () => {
            closed.openUnsafe();
          };
          // eslint-disable-next-line unicorn/prefer-add-event-listener -- as above
          server.onerror = (error) => {
            void run(report(failureDetail(error), {}, "Error"));
          };
          yield* attempt(() => sdk.connect(transport));

          return {
            subscriptions,
            ping: Effect.ignore(
              Effect.tryPromise((signal) =>
                server.request(
                  { method: "ping" },
                  { signal, timeout: NO_TIMEOUT },
                ),
              ),
            ),
            tellUpdated: (uri) =>
              attempt(() => server.sendResourceUpdated({ uri })),
            tellListChanged: attempt(() => server.sendResourceListChanged()),
            closed: closed.await,
            close: Effect.promise(() => sdk.close()),
          };
        }),
    };
  });
