import { expect, test } from "bun:test";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { bundleServer } from "../../tooling/src/build.ts";
import {
  oneByteSource,
  writeBundleOneByte,
} from "../../tooling/src/one-byte-source.ts";
import { withTempDir } from "../support/temp.ts";

const repoRoot = resolve(import.meta.dir, "..", "..");

const DASH = "\u2014";
const ELLIPSIS = "\u2026";
const QUOTE = "\u2019";
const PI = "\u03c0";
const GRIN = "\u{1f600}";
const MATH_X = "\u{1d465}";
const LINE_SEPARATOR = "\u2028";
const IDEOGRAPHIC_SPACE = "\u3000";

const ABOVE_LATIN1 = /[^\u0000-\u00ff]/u;

/** What the function body `source` returns. */
function evaluated(source: string): unknown {
  return new Function(source)();
}

test.each([
  ["a string", `return "a${DASH}b${ELLIPSIS}";`],
  ["a single-quoted string", `return 'it${QUOTE}s';`],
  [
    "an untagged template",
    "return `x" + DASH + "${1 + 1}" + ELLIPSIS + "${2}" + QUOTE + "`;",
  ],
  ["a string, escaped needlessly", `return "\\${DASH}";`],
  ["a string's line continuation", `return "a\\${LINE_SEPARATOR}b";`],
  ["a string, beyond the Basic Multilingual Plane", `return "${GRIN}";`],
  ["an identifier", `const ${PI} = 3; return ${PI} + 1;`],
  ["a property's name", `return ({ ${PI}: 1 }).${PI};`],
  [
    "an identifier, beyond the Basic Multilingual Plane",
    `const ${MATH_X} = 2; return ${MATH_X};`,
  ],
  ["comments", `/* ${DASH} */ return 1; // ${DASH}${ELLIPSIS}`],
  ["whitespace", `return 1${IDEOGRAPHIC_SPACE}+${IDEOGRAPHIC_SPACE}2;`],
  ["a line break", `const a = 1${LINE_SEPARATOR}return a;`],
])(
  "a character above U+00FF in %s is written as what means the same there",
  (_, source) => {
    const written = oneByteSource(source, "case.js");
    expect(written.kept).toEqual([]);
    expect(written.source).not.toMatch(ABOVE_LATIN1);
    expect(evaluated(written.source)).toEqual(evaluated(source));
  },
);

test.each([
  ["tagged template", `return String.raw\`a${DASH}\`;`],
  [
    "tagged template",
    "return ((strings) => strings.raw[0])`" + DASH + "${1}`;",
  ],
  ["regular expression", `return /${DASH}/u.source;`],
] as const)(
  "a character above U+00FF in a %s is kept, as its escape would not mean the same",
  (within, source) => {
    const written = oneByteSource(source, "case.js");
    expect(written.source).toBe(source);
    expect(written.kept).toEqual([{ line: 1, character: DASH, within }]);
  },
);

test("a source of Latin-1 alone is left as it is", () => {
  const source = `return "caf\u00e9";`;
  expect(oneByteSource(source, "case.js")).toEqual({ source, kept: [] });
});

/** The template a template's token is of. */
function templateOf(token: ts.TemplateLiteralToken): ts.Node {
  return ts.isNoSubstitutionTemplateLiteral(token)
    ? token
    : ts.isTemplateHead(token)
      ? token.parent
      : token.parent.parent;
}

/**
 * What a module's program reads of how it is written: each string's and
 * template's value, a tagged template's raw strings, each regular
 * expression's source, and each identifier's name, in order.
 */
function valuesOf(source: string): string[] {
  const file = ts.createSourceFile(
    "module.js",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const values: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isRegularExpressionLiteral(node))
      values.push(node.text);
    else if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node))
      values.push(node.text);
    else if (ts.isTemplateLiteralToken(node))
      values.push(
        node.text,
        ...(ts.isTaggedTemplateExpression(templateOf(node).parent)
          ? [node.rawText ?? ""]
          : []),
      );
    ts.forEachChild(node, visit);
  };
  visit(file);
  return values;
}

test("the server's bundle, written one byte a character, holds every value it held as bun build wrote it", async () => {
  await withTempDir(async (dir) => {
    const built = join(dir, "built");
    const written = join(dir, "written");
    await bundleServer(repoRoot, built);
    cpSync(built, written, { recursive: true });
    writeBundleOneByte(written);
    const modules = readdirSync(built).filter((name) => name.endsWith(".js"));
    // bun build wrote some characters above U+00FF.
    expect(
      modules.some((name) =>
        ABOVE_LATIN1.test(readFileSync(join(built, name), "utf8")),
      ),
    ).toBe(true);
    for (const name of modules) {
      const before = readFileSync(join(built, name), "utf8");
      const after = readFileSync(join(written, name), "utf8");
      expect(after).not.toMatch(ABOVE_LATIN1);
      expect(valuesOf(after)).toEqual(valuesOf(before));
    }
  });
});
