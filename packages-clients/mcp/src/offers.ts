/** What a server offers its clients: tools they call, and resources they read. */
import { type ToolAnnotations } from "@modelcontextprotocol/server";
import { type Effect, type Option } from "effect";

import { type ObjectSchema, standardOf } from "./schemas.ts";

/** Who asks. */
export interface Caller {
  /** The MCP session they ask in, where what carries their messages has sessions. */
  readonly sessionId: Option.Option<string>;
}

export type Content =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      /** In base64. */
      readonly data: string;
      readonly mimeType: string;
    };

/** What a tool answers: for a program, and for a model. */
export interface Answer<A> {
  readonly structured: A;
  readonly content: ReadonlyArray<Content>;
}

interface About<I, O> {
  readonly title: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
  readonly input: ObjectSchema<I>;
  readonly output: ObjectSchema<O>;
}

/** A tool, of whatever it takes and answers: `use` is given both. */
export interface Tool {
  readonly name: string;
  readonly use: <R>(
    user: <I, O>(
      tool: Omit<About<I, O>, "input" | "output"> & {
        readonly input: ReturnType<typeof standardOf<I>>;
        readonly output: ReturnType<typeof standardOf<O>>;
        readonly answer: (
          input: I,
          caller: Caller,
        ) => Effect.Effect<Answer<O>, Error>;
      },
    ) => R,
  ) => R;
}

/** The tool `name`: its caller is told a failure's message. */
export const tool = <I, O>(
  name: string,
  about: About<I, O>,
  answer: (input: I, caller: Caller) => Effect.Effect<Answer<O>, Error>,
): Tool => {
  const offered = {
    ...about,
    input: standardOf(about.input),
    output: standardOf(about.output),
    answer,
  };
  return { name, use: (user) => user(offered) };
};

/** What a resource holds. */
export type Contents =
  | { readonly mimeType: string; readonly text: string }
  | {
      readonly mimeType: string;
      /** In base64. */
      readonly blob: string;
    };

interface ResourceAbout {
  readonly title: string;
  readonly description: string;
  readonly mimeType?: string;
}

/** A resource at one address. */
export interface FixedResource extends ResourceAbout {
  readonly name: string;
  readonly uri: string;
  readonly read: Effect.Effect<Contents, Error>;
}

/** The resources whose addresses a template is of, `{variables}` in it. */
export interface ResourceTemplate extends ResourceAbout {
  readonly name: string;
  readonly uriTemplate: string;
  /** Those there are, where they are to be listed. */
  readonly list?: Effect.Effect<
    ReadonlyArray<{ readonly uri: string; readonly name: string }>
  >;
  readonly read: (
    variable: (name: string) => string,
  ) => Effect.Effect<Contents, Error>;
}
