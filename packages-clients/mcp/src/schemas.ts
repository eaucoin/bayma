/** Schemas as the protocol's SDK takes them, and what is said of arguments they do not admit. */
import { type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { Array as Arr, Option, Predicate, Result, Schema } from "effect";

/** A schema of what is told a tool, or what it answers: an object, as JSON has it. */
export type ObjectSchema<A> = Schema.Codec<A, unknown>;

/** As much of a property's JSON Schema as says why a value is not admitted. */
const Property = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  enum: Schema.optionalKey(Schema.Array(Schema.String)),
  pattern: Schema.optionalKey(Schema.String),
  minLength: Schema.optionalKey(Schema.Number),
  minimum: Schema.optionalKey(Schema.Number),
  exclusiveMinimum: Schema.optionalKey(Schema.Number),
  maximum: Schema.optionalKey(Schema.Number),
});
type Property = typeof Property.Type;
const ObjectJson = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, Property)),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeObjectJson = Schema.decodeUnknownOption(ObjectJson);

interface Issue {
  readonly message: string;
  readonly path: ReadonlyArray<string>;
}

const nameOf = (value: unknown): string => {
  if (value === null) {
    return "null";
  }
  return Array.isArray(value) ? "array" : typeof value;
};

const quoted = (values: ReadonlyArray<string>): string =>
  values.map((value) => JSON.stringify(value)).join("|");

/** Why `type` does not admit `value`, which is not one of `type`. */
const typeIssue = (type: string, value: unknown): Option.Option<string> => {
  const expected = type === "integer" ? "number" : type;
  if (nameOf(value) !== expected) {
    return Option.some(
      `Invalid input: expected ${expected}, received ${nameOf(value)}`,
    );
  }
  return type === "integer" && !Number.isInteger(value)
    ? Option.some("Invalid input: expected int, received number")
    : Option.none();
};

const textIssue = (
  { pattern, minLength = 0 }: Property,
  value: string,
): Option.Option<string> => {
  if (value.length < minLength) {
    return Option.some(
      `Too small: expected string to have >=${minLength} characters`,
    );
  }
  return pattern !== undefined && !new RegExp(pattern, "u").test(value)
    ? Option.some(`Invalid string: must match pattern /${pattern}/`)
    : Option.none();
};

const numberIssue = (
  {
    minimum = -Infinity,
    exclusiveMinimum = -Infinity,
    maximum = Infinity,
  }: Property,
  value: number,
): Option.Option<string> => {
  if (value < minimum) {
    return Option.some(`Too small: expected number to be >=${minimum}`);
  }
  if (value <= exclusiveMinimum) {
    return Option.some(`Too small: expected number to be >${exclusiveMinimum}`);
  }
  return value > maximum
    ? Option.some(`Too big: expected number to be <=${maximum}`)
    : Option.none();
};

/** Why `property` does not admit `value`, where it does not. */
const issueOf = (property: Property, value: unknown): Option.Option<string> => {
  if (property.enum !== undefined) {
    if (property.enum.some((each) => each === value)) {
      return Option.none();
    }
    return Option.some(
      property.enum.length === 1
        ? `Invalid input: expected ${quoted(property.enum)}`
        : `Invalid option: expected one of ${quoted(property.enum)}`,
    );
  }
  return Option.orElse(
    Option.flatMap(Option.fromUndefinedOr(property.type), (type) =>
      typeIssue(type, value),
    ),
    () => {
      if (typeof value === "string") {
        return textIssue(property, value);
      }
      return typeof value === "number"
        ? numberIssue(property, value)
        : Option.none();
    },
  );
};

const unrecognized = (keys: ReadonlyArray<string>): ReadonlyArray<Issue> => {
  if (!Arr.isReadonlyArrayNonEmpty(keys)) {
    return [];
  }
  const named = keys.map((key) => JSON.stringify(key)).join(", ");
  return [
    {
      message: `Unrecognized key${keys.length === 1 ? "" : "s"}: ${named}`,
      path: [],
    },
  ];
};

/** Why an object of `json`'s does not admit `value`, a property at a time. */
const issuesOf = (
  json: typeof ObjectJson.Type,
  value: unknown,
): ReadonlyArray<Issue> => {
  if (!Predicate.isReadonlyObject(value)) {
    return [
      {
        message: `Invalid input: expected object, received ${nameOf(value)}`,
        path: [],
      },
    ];
  }
  const given = new Map<string, unknown>(Object.entries(value));
  const { properties = {}, required = [] } = json;
  const wrong = Object.entries(properties).flatMap(([key, property]) =>
    !required.includes(key) && given.get(key) === undefined
      ? []
      : Option.match(issueOf(property, given.get(key)), {
          onNone: () => [],
          onSome: (message) => [{ message, path: [key] }],
        }),
  );
  return [
    ...wrong,
    ...unrecognized(
      [...given.keys()].filter((key) => !Object.hasOwn(properties, key)),
    ),
  ];
};

interface JsonObject {
  readonly [key: string]: Schema.Json;
}
const isObject = (json: Schema.Json | undefined): json is JsonObject =>
  Predicate.isObject(json) && !Array.isArray(json);

/** `json` with each choice of one in it as that one, which is all it says. */
const unwrapped = (json: Schema.Json): Schema.Json => {
  if (Array.isArray(json)) {
    return json.map(unwrapped);
  }
  if (!isObject(json)) {
    return json;
  }
  const { anyOf, ...rest } = json;
  const only =
    Array.isArray(anyOf) && anyOf.length === 1
      ? anyOf.find(isObject)
      : undefined;
  return Object.fromEntries(
    Object.entries(only === undefined ? json : { ...only, ...rest }).map(
      ([key, each]) => [key, unwrapped(each)],
    ),
  );
};

const decodeJson = Schema.decodeUnknownSync(Schema.Json);
const decodeJsonObject = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, Schema.Json),
);

/**
 * `schema` as the SDK takes it, its JSON Schema made once for every server that offers it. It admits
 * no property it does not name.
 */
export const standardOf = <A>(
  schema: ObjectSchema<A>,
): StandardSchemaWithJSON<A> => {
  const { schema: document } = Schema.toJsonSchemaDocument(schema, {
    onExcessProperty: "error",
  });
  const json = decodeJsonObject(unwrapped(decodeJson(document)));
  const described = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    ...json,
  };
  const object = Option.getOrElse(decodeObjectJson(json), () => ({}));
  const decode = Schema.decodeUnknownResult(schema, {
    onExcessProperty: "error",
  });
  return {
    "~standard": {
      version: 1,
      vendor: "effect",
      validate: (value) =>
        Result.match(decode(value), {
          onSuccess: (decoded) => ({ value: decoded }),
          onFailure: ({ message }) => {
            const issues = issuesOf(object, value);
            return {
              issues: Arr.isReadonlyArrayNonEmpty(issues)
                ? issues
                : [{ message }],
            };
          },
        }),
      jsonSchema: { input: () => described, output: () => described },
    },
  };
};
