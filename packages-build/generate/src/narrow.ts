/**
 * An API's description (Swagger 2.0), narrowed to what is used of it: the operations named, and of
 * each thing they take or give, the fields named. What is not used is not decoded, so that an
 * engine which answers it differently than it says is no failure of ours.
 */
import { Predicate, Result, Schema } from "effect";

/**
 * How a field is given: always there, always there but perhaps null, or perhaps not there. What an
 * API's description says of this is often not so, which is why it is said again here.
 */
export type Given = "present" | "nullable" | "optional";

/** What is used of an API. */
export interface Used {
  readonly operations: ReadonlyArray<string>;
  /** The fields used of each definition, and of what an operation takes that has no name. */
  readonly fields: Readonly<Record<string, Readonly<Record<string, Given>>>>;
}

type Json = Schema.Json;
interface JsonObject {
  readonly [key: string]: Json;
}

const Described = Schema.Record(Schema.String, Schema.Json);

/** As much of a description as narrowing it reads; the rest is carried along. */
export const Description = Schema.StructWithRest(
  Schema.Struct({
    swagger: Schema.Literal("2.0"),
    definitions: Schema.Record(Schema.String, Described),
    paths: Schema.Record(Schema.String, Described),
  }),
  [Described],
);
export type Description = typeof Description.Type;

/** What is used of a description is not in it, or is used without saying which of its fields. */
export class NotDescribed extends Schema.TaggedError<NotDescribed>()(
  "NotDescribed",
  { what: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return this.what.join("\n");
  }
}

const METHODS = ["get", "post", "put", "delete", "head"] as const;
const DEFINITIONS = "#/definitions/";

const isObject = (value: Json | undefined): value is JsonObject =>
  Predicate.isObject(value) && !Array.isArray(value);
const objectAt = (value: JsonObject, key: string): JsonObject => {
  const at = value[key];
  return isObject(at) ? at : {};
};

/** A field as it is given. What is beside a reference is not read, so one that may be null holds it. */
const asGiven = (field: JsonObject, given: Given): JsonObject => {
  if (given === "present") {
    return field;
  }
  return "$ref" in field
    ? { allOf: [field], "x-nullable": true }
    : { ...field, "x-nullable": true };
};

/** `description`, of which only what `used` names is left. */
export const narrow = (
  description: Description,
  used: Used,
): Result.Result<Description, NotDescribed> => {
  const wrong: Array<string> = [];
  const seen = new Set<string>();
  const definitions = new Map<string, JsonObject>();

  /** The fields used of `schema`, which is that of `of` or a part of it. */
  const withFields = (schema: JsonObject, of: string): JsonObject => {
    const fields = used.fields[of];
    if (fields === undefined) {
      wrong.push(`${of} is used, but not which of its fields`);
      return {};
    }
    const described = objectAt(schema, "properties");
    const kept = Object.entries(fields).flatMap(([name, given]) => {
      const field = described[name];
      if (!isObject(field)) {
        return [];
      }
      seen.add(`${of}.${name}`);
      return [{ name, given, field: narrowed(field, of) }];
    });
    return {
      type: "object",
      properties: Object.fromEntries(
        kept.map(({ name, given, field }) => [name, asGiven(field, given)]),
      ),
      required: kept.flatMap(({ name, given }) =>
        given === "optional" ? [] : [name],
      ),
    };
  };

  const define = (name: string): void => {
    if (definitions.has(name)) {
      return;
    }
    const definition = description.definitions[name];
    if (definition === undefined) {
      wrong.push(`${name} is not described`);
      return;
    }
    // Before it is narrowed, as it may hold itself.
    definitions.set(name, {});
    definitions.set(name, narrowed(definition, name));
  };

  const narrowed = (value: JsonObject, of: string): JsonObject => {
    const reference = value["$ref"];
    if (typeof reference === "string" && reference.startsWith(DEFINITIONS)) {
      define(reference.slice(DEFINITIONS.length));
      return value;
    }
    if ("properties" in value) {
      return withFields(value, of);
    }
    // An example is no part of what is used, and may be of what is not.
    const { example: _example, examples: _examples, ...rest } = value;
    return Object.fromEntries(
      Object.entries(rest).map(([key, each]) => [key, within(each, of)]),
    );
  };
  const within = (value: Json, of: string): Json => {
    if (isObject(value)) {
      return narrowed(value, of);
    }
    return Array.isArray(value)
      ? value.map((each: Json) => within(each, of))
      : value;
  };

  const paths = Object.entries(description.paths).flatMap(([path, item]) => {
    const kept = METHODS.flatMap((method) => {
      const operation = objectAt(item, method);
      const id = operation["operationId"];
      if (typeof id !== "string" || !used.operations.includes(id)) {
        return [];
      }
      seen.add(id);
      return [{ method, operation: narrowed(operation, id) }];
    });
    return kept.length === 0
      ? []
      : [
          {
            path,
            item: Object.fromEntries(
              kept.map(({ method, operation }) => [method, operation]),
            ),
          },
        ];
  });

  const named = [
    ...used.operations,
    ...Object.entries(used.fields).flatMap(([of, fields]) =>
      Object.keys(fields).map((field) => `${of}.${field}`),
    ),
  ];
  wrong.push(
    ...named.flatMap((name) =>
      seen.has(name) ? [] : [`${name} is not described`],
    ),
  );
  return wrong.length > 0
    ? Result.fail(new NotDescribed({ what: wrong }))
    : Result.succeed({
        ...description,
        definitions: Object.fromEntries(definitions),
        paths: Object.fromEntries(paths.map(({ path, item }) => [path, item])),
      });
};
