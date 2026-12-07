import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

// V8 holds a script's source in the heap one byte a character while every
// character of it is Latin-1, U+0000 to U+00FF, and two bytes a character,
// the whole of it, once one is not. The bundle's main chunk is over a million
// characters, which a few dashes and ellipses in its strings would double in
// the heap of every server for as long as it runs. Each such character is
// written instead as what means the same where it stands: an escape in a
// string, an untagged template or an identifier, an escape's letters in a
// comment, where they are only text, and a plain space or line break for
// whitespace between tokens. In a tagged template, whose tag may read its raw
// strings, and in a regular expression, whose source may be read as text, an
// escape would not mean the same: one there is kept, and named, as is one
// anywhere else. A source TypeScript's parser does not read as JavaScript
// whole, as one with an identifier of a Unicode newer than the parser knows,
// is refused rather than guessed at. Each step is linear in the source.

/** Where a character above U+00FF stands, as it is written there. */
type Holder =
  | "string"
  | "template"
  | "identifier"
  | "tagged template"
  | "regular expression"
  | "comment"
  | "whitespace"
  | "token";

/** A character above U+00FF that no escape would leave meaning the same. */
export interface KeptCharacter {
  readonly line: number;
  readonly character: string;
  readonly within: Holder;
}

const ABOVE_LATIN1 = /[^\u0000-\u00ff]/gu;
const HOLDS_ABOVE_LATIN1 = /[^\u0000-\u00ff]/u;

/** JavaScript's line terminators above Latin-1: LINE and PARAGRAPH SEPARATOR. */
const LINE_TERMINATORS = new Set([0x2028, 0x2029]);

function unicodeEscape(codeUnit: number): string {
  return `\\u${codeUnit.toString(16).padStart(4, "0")}`;
}

/**
 * A string's or template's token, `text`, each character above Latin-1 an
 * escape of it: one escaped needlessly, `\` before it, an escape too, and a
 * line continuation, `\` before a line terminator, nothing, as it adds
 * nothing to the value.
 */
function escapedLiteral(text: string): string {
  let escaped = "";
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (text[index] === "\\") {
      const next = text.charCodeAt(index + 1);
      if (next > 0xff) {
        if (!LINE_TERMINATORS.has(next)) escaped += unicodeEscape(next);
      } else {
        escaped += text.slice(index, index + 2);
      }
      index++;
    } else {
      escaped += unit > 0xff ? unicodeEscape(unit) : text[index];
    }
  }
  return escaped;
}

/** An identifier's token, `text`, each code point above Latin-1 an escape. */
function escapedIdentifier(text: string): string {
  return text.replace(ABOVE_LATIN1, (character) => {
    const point = character.codePointAt(0)!;
    return point > 0xffff ? `\\u{${point.toString(16)}}` : unicodeEscape(point);
  });
}

/** A comment's character above Latin-1 as an escape's letters. */
function escapedCommentText(character: string): string {
  return character
    .split("")
    .map((unit) => unicodeEscape(unit.charCodeAt(0)))
    .join("");
}

/** How the token `node` holds what it is written with, if it is one that may. */
function holderOf(node: ts.Node): Holder | undefined {
  if (ts.isStringLiteral(node)) return "string";
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node))
    return "identifier";
  if (ts.isRegularExpressionLiteral(node)) return "regular expression";
  const template = ts.isNoSubstitutionTemplateLiteral(node)
    ? node
    : ts.isTemplateHead(node)
      ? node.parent
      : ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
        ? node.parent.parent
        : undefined;
  if (template === undefined) return undefined;
  return ts.isTaggedTemplateExpression(template.parent)
    ? "tagged template"
    : "template";
}

/**
 * The module `source` as TypeScript's parser reads it, which must be all of
 * it: a source it reads errors in is refused.
 */
export function parsedWhole(source: string, fileName: string): ts.SourceFile {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const host = ts.createCompilerHost({});
  const program = ts.createProgram({
    rootNames: [fileName],
    options: { allowJs: true, noLib: true, noResolve: true, types: [] },
    host: {
      ...host,
      getSourceFile: (name) => (name === fileName ? file : undefined),
      fileExists: (name) => name === fileName,
      readFile: (name) => (name === fileName ? source : undefined),
    },
  });
  const errors = program.getSyntacticDiagnostics(file);
  if (errors.length > 0)
    throw new Error(
      `TypeScript's parser does not read ${fileName} whole, so where its characters above U+00FF stand is not known: ${errors
        .map((error) => {
          const { line, character } = file.getLineAndCharacterOfPosition(
            error.start ?? 0,
          );
          return `${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`;
        })
        .join("; ")}`,
    );
  return file;
}

/** Where each of `indices`, in no token that holds what it is written with, stands. */
function betweenTokens(
  file: ts.SourceFile,
  indices: readonly number[],
): Map<number, Holder> {
  const text = file.text;
  const found = new Map<number, Holder>();
  // Each of `at`, in the trivia from `from`: in a comment, the scanner says,
  // or whitespace, or else in something that is neither.
  const inTrivia = (from: number, at: readonly number[]): void => {
    // The scanner says those on the line `from` is on as trailing comments
    // of what is before, and those on later lines as leading of what is
    // after; from the start of the file, all of them as leading.
    const comments = [
      ...(from === 0 ? [] : (ts.getTrailingCommentRanges(text, from) ?? [])),
      ...(ts.getLeadingCommentRanges(text, from) ?? []),
    ];
    let comment = 0;
    for (const index of at) {
      while (comment < comments.length && comments[comment]!.end <= index)
        comment++;
      found.set(
        index,
        comment < comments.length && comments[comment]!.pos <= index
          ? "comment"
          : /^\s$/u.test(String.fromCodePoint(text.codePointAt(index)!))
            ? "whitespace"
            : "token",
      );
    }
  };
  // Down the tree only where such a character is, each node's tokens and
  // nodes in order, and the trivia before each and after the last: each
  // level is gone through once.
  const within = (node: ts.Node, at: readonly number[]): void => {
    let next = 0;
    let after = node.getFullStart();
    for (const child of node.getChildren(file)) {
      if (next === at.length) return;
      const start = child.getStart(file);
      const before: number[] = [];
      for (; next < at.length && at[next]! < start; next++)
        before.push(at[next]!);
      if (before.length > 0) inTrivia(child.getFullStart(), before);
      const inside: number[] = [];
      for (; next < at.length && at[next]! < child.end; next++)
        inside.push(at[next]!);
      if (inside.length > 0) {
        if (child.getChildCount(file) === 0)
          for (const index of inside) found.set(index, "token");
        else within(child, inside);
      }
      after = child.end;
    }
    if (next < at.length) inTrivia(after, at.slice(next));
  };
  within(file, indices);
  return found;
}

/**
 * The JavaScript module `source` with each character above U+00FF written as
 * what means the same where it stands, and those kept, where nothing would.
 * Throws if TypeScript's parser does not read it whole.
 */
export function oneByteSource(
  source: string,
  fileName: string,
): { readonly source: string; readonly kept: readonly KeptCharacter[] } {
  const above = [...source.matchAll(ABOVE_LATIN1)].map(
    ({ index, 0: character }) => ({ index, character }),
  );
  if (above.length === 0) return { source, kept: [] };
  const file = parsedWhole(source, fileName);
  // The tokens that hold such a character, in order: a node's full start is
  // never before the one visited before it, so one cursor through `above`
  // finds what each holds.
  const tokens: { start: number; end: number; holder: Holder }[] = [];
  let cursor = 0;
  const visit = (node: ts.Node): void => {
    while (cursor < above.length && above[cursor]!.index < node.getFullStart())
      cursor++;
    if (cursor === above.length || above[cursor]!.index >= node.end) return;
    const holder = holderOf(node);
    if (holder !== undefined) {
      const start = node.getStart(file);
      let first = cursor;
      while (first < above.length && above[first]!.index < start) first++;
      if (first < above.length && above[first]!.index < node.end)
        tokens.push({ start, end: node.end, holder });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Each character in one of those tokens, or else where it stands.
  const outside: number[] = [];
  let token = 0;
  for (const { index } of above) {
    while (token < tokens.length && tokens[token]!.end <= index) token++;
    if (token === tokens.length || tokens[token]!.start > index)
      outside.push(index);
  }
  const between = betweenTokens(file, outside);
  let written = "";
  let from = 0;
  const kept: KeptCharacter[] = [];
  const keep = (index: number, character: string, within: Holder) =>
    kept.push({
      line: file.getLineAndCharacterOfPosition(index).line + 1,
      character,
      within,
    });
  token = 0;
  for (const { index, character } of above) {
    if (index < from) continue;
    while (token < tokens.length && tokens[token]!.end <= index) token++;
    const holding =
      token < tokens.length && tokens[token]!.start <= index
        ? tokens[token]!
        : undefined;
    if (holding === undefined) {
      const where = between.get(index)!;
      written += source.slice(from, index);
      if (where === "comment") written += escapedCommentText(character);
      else if (where === "whitespace")
        written += LINE_TERMINATORS.has(character.charCodeAt(0)) ? "\n" : " ";
      else {
        keep(index, character, where);
        written += character;
      }
      from = index + character.length;
      continue;
    }
    const text = source.slice(holding.start, holding.end);
    written += source.slice(from, holding.start);
    if (holding.holder === "string" || holding.holder === "template") {
      written += escapedLiteral(text);
    } else if (holding.holder === "identifier") {
      written += escapedIdentifier(text);
    } else {
      for (const held of text.matchAll(ABOVE_LATIN1))
        keep(holding.start + held.index, held[0], holding.holder);
      written += text;
    }
    from = holding.end;
  }
  return { source: written + source.slice(from), kept };
}

/**
 * Writes each module of the bundle in `bundleDir` with every character above
 * U+00FF as what means the same where it stands. Throws, having written
 * nothing, naming each, if one is where nothing would, or in a file of the
 * bundle other than a module, which bun build writes none of and which
 * nothing here would know how to escape.
 */
export function writeBundleOneByte(bundleDir: string): void {
  const refused: string[] = [];
  const rewritten: { path: string; source: string }[] = [];
  for (const name of readdirSync(bundleDir).sort()) {
    const path = join(bundleDir, name);
    const source = readFileSync(path, "utf8");
    if (!name.endsWith(".js")) {
      if (HOLDS_ABOVE_LATIN1.test(source))
        refused.push(`${path} holds characters above U+00FF and is no module`);
      continue;
    }
    const written = oneByteSource(source, path);
    for (const { line, character, within } of written.kept)
      refused.push(
        `${path}:${line} holds ${character} (U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}) in a ${within}`,
      );
    if (written.source !== source)
      rewritten.push({ path, source: written.source });
  }
  if (refused.length > 0)
    throw new Error(
      `the bundle holds characters above U+00FF that no escape would leave meaning the same, which would have V8 hold its source two bytes a character: ${refused.join("; ")}`,
    );
  // Each module whole or not at all.
  for (const { path, source } of rewritten) {
    writeFileSync(`${path}.one-byte`, source);
    renameSync(`${path}.one-byte`, path);
  }
}
