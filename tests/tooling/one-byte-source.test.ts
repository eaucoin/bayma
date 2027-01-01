import { expect, live, promised, slow } from "@bayma/testing";
import { cpSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { bundleServer } from "../../tooling/src/build.ts";
import {
  oneByteSource,
  parsedWhole,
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
const EM_SPACE = "\u2003";
const BYTE_ORDER_MARK = "\ufeff";
const CHECK_MARK = "\u2713";

const ABOVE_LATIN1 = /[^\u0000-\u00ff]/u;

/** What the function body `source` returns. */
function evaluated(source: string): unknown {
  return new Function(source)();
}

for (const [where, source] of [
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
  ["a shorthand property", `const ${PI} = 1; return ({ ${PI} }).${PI};`],
  [
    "a shorthand property, beyond the Basic Multilingual Plane",
    `const ${MATH_X} = 2; return ({ ${MATH_X} })[${JSON.stringify(MATH_X)}];`,
  ],
  [
    "a private name",
    `class A { #${PI} = 3; get() { return this.#${PI}; } } return new A().get();`,
  ],
  [
    "a private name, beyond the Basic Multilingual Plane",
    `class A { #${MATH_X} = 4; get() { return this.#${MATH_X}; } } return new A().get();`,
  ],
  ["a label", `${PI}: for (;;) { break ${PI}; } return 5;`],
  [
    "a getter and a setter",
    `const o = { v: 0, get ${PI}() { return this.v; }, set ${PI}(v) { this.v = v; } }; o.${PI} = 6; return o.${PI};`,
  ],
  ["a method", `return ({ ${PI}() { return 7; } }).${PI}();`],
  ["a function's name", `function ${PI}() {} return ${PI}.name;`],
  ["a quoted key", `return Object.keys({ "${PI}${DASH}": 1 });`],
  ["a computed key", `return Object.keys({ ["${DASH}" + "${ELLIPSIS}"]: 1 });`],
  [
    "a directive",
    `"${DASH}"; return (function () { return this; })() === undefined;`,
  ],
  [
    "a directive before use strict",
    `"${DASH}"; "use strict"; return (function () { return this; })() === undefined;`,
  ],
  [
    "a string, escaped needlessly beyond the Basic Multilingual Plane",
    `return "\\${GRIN}";`,
  ],
  ["a template's line continuation", "return `a\\" + LINE_SEPARATOR + "b`;"],
  ["a string's line separator", `return "a${LINE_SEPARATOR}b";`],
  ["an em space between tokens", `return 1${EM_SPACE}+ 2;`],
  ["a byte order mark between tokens", `return 1${BYTE_ORDER_MARK}+ 2;`],
  [
    "a line comment that ends a block comment",
    `// */ ${DASH} ${CHECK_MARK}\nreturn 1;`,
  ],
  ["a block comment's end", `/* ${DASH}*/ return 1;`],
  [
    "an untagged template in a tagged one",
    "return String.raw`a${`" + DASH + "`}b`;",
  ],
  [
    "an identifier escaped already",
    `const \\u03c0x = 1; return ${PI}x + \\u03c0x;`,
  ],
  [
    "a division beside a regular expression",
    `const a = 4, g = 2; return [a / g / 1, /a/g.test("a${DASH}"), "${DASH}".length];`,
  ],
  ["optional chaining", `const o = { ${PI}: { x: 1 } }; return o?.${PI}?.x;`],
]) {
  live(
    `a character above U+00FF in ${where} is written as what means the same there`,
    promised(() => {
      const written = oneByteSource(source, "case.js");
      expect(written.kept).toEqual([]);
      expect(written.source).not.toMatch(ABOVE_LATIN1);
      expect(evaluated(written.source)).toEqual(evaluated(source));
    }),
  );
}

for (const [within, source] of [
  ["tagged template", `return String.raw\`a${DASH}\`;`],
  [
    "tagged template",
    "return ((strings) => strings.raw[0])`" + DASH + "${1}`;",
  ],
  ["regular expression", `return /${DASH}/u.source;`],
] as const) {
  live(
    `a character above U+00FF in a ${within} is kept, as its escape would not mean the same`,
    promised(() => {
      const written = oneByteSource(source, "case.js");
      expect(written.source).toBe(source);
      expect(written.kept).toEqual([{ line: 1, character: DASH, within }]);
    }),
  );
}

for (const [where, character] of [
  ["beyond the Basic Multilingual Plane", "\u{105c0}"],
  ["in the Basic Multilingual Plane", "\ua7cb"],
]) {
  live(
    `a source with an identifier character TypeScript does not know, ${where}, is refused`,
    promised(() => {
      const source = `const a${character} = 7; return a${character};`;
      expect(() => oneByteSource(source, "case.js")).toThrow(
        "TypeScript's parser does not read case.js whole",
      );
    }),
  );
}

slow(
  "a source of many characters above U+00FF is written in time linear in it",
  "programs are run",
  promised(() => {
    const source = `${Array.from(
      { length: 20_000 },
      (_, index) => `const a${index} = "${DASH}" + /* ${DASH} */ "x";`,
    ).join("\n")}\nreturn a0 + a19999;`;
    const written = oneByteSource(source, "many.js");
    expect(written.source).not.toMatch(ABOVE_LATIN1);
    expect(evaluated(written.source)).toBe(evaluated(source));
  }),
  { millis: 10_000 },
);

live(
  "a bundle with a character no escape would leave meaning the same is left as bun build wrote it",
  promised(() => {
    withTempDir((dir) => {
      const escapable = `export const a = "${DASH}";\n`;
      writeFileSync(join(dir, "a.js"), escapable);
      writeFileSync(join(dir, "b.js"), `export const b = /${DASH}/;\n`);
      expect(() => writeBundleOneByte(dir)).toThrow(
        `${join(dir, "b.js")}:1 holds ${DASH} (U+2014) in a regular expression`,
      );
      expect(readFileSync(join(dir, "a.js"), "utf8")).toBe(escapable);
      expect(readdirSync(dir).sort()).toEqual(["a.js", "b.js"]);
    });
  }),
);

live(
  "a file of the bundle other than a module, holding a character above U+00FF, is refused",
  promised(() => {
    withTempDir((dir) => {
      const escapable = `export const a = "${DASH}";\n`;
      writeFileSync(join(dir, "a.js"), escapable);
      writeFileSync(join(dir, "b.mjs"), escapable);
      expect(() => writeBundleOneByte(dir)).toThrow(
        `${join(dir, "b.mjs")} holds characters above U+00FF and is no module`,
      );
      expect(readFileSync(join(dir, "a.js"), "utf8")).toBe(escapable);
    });
  }),
);

live(
  "a source of Latin-1 alone is left as it is",
  promised(() => {
    const source = `return "caf\u00e9";`;
    expect(oneByteSource(source, "case.js")).toEqual({ source, kept: [] });
  }),
);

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

slow(
  "the server's bundle, written one byte a character, holds every value it held as bun build wrote it",
  "programs are run",
  promised(async () => {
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
        expect(() => parsedWhole(after, name)).not.toThrow();
        expect(valuesOf(after)).toEqual(valuesOf(before));
      }
    });
  }),
);
