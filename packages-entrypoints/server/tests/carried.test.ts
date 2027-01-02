/** What a session is given by the payload besides its language, used as the runtimes' skills say. */
import { expect, slow } from "@bayma/testing";
import { home, payload, TRIED } from "@bayma/trial";
import { Effect, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { put, talk, transcript } from "./talk.ts";

const WHY = "its sessions are run";

/** Where the payload keeps `names`. */
const carried = (...names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join(yield* payload, ...names);
  });

slow(
  "Bun and Python open the toolbelt, and use what it holds",
  WHY,
  Effect.gen(function* () {
    const toolbelt = JSON.stringify(yield* carried("toolbelt"));
    expect(
      yield* talk("bun", [
        `const { toolbelt } = await (await import(${toolbelt} + "/toolbelt.ts")).openToolbelt();
const tree = toolbelt.astGrep.napi.parse("python", "def greet(): pass\\n");
tree.root().findAll({ rule: { kind: "function_definition" } }).length`,
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok; 1
      "
    `);
    expect(
      yield* talk(
        "python",
        [
          `import sys
sys.path.insert(0, ${toolbelt})
from bayma_toolbelt import open_toolbelt
toolbelt = open_toolbelt()["toolbelt"]
ran = toolbelt.run_pytest(".", extra_args=("-q", "-p", "no:cacheprovider"), cwd=".")
ran.stdout.strip().splitlines()[-1].split(" in ")[0]`,
        ],
        { files: { "test_probe.py": "def test_probe():\n    assert True\n" } },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok; '1 passed'
      "
    `);
  }),
  TRIED,
);

slow(
  "a Rust session has the toolbelt's locked crates of the payload, without a network",
  WHY,
  Effect.gen(function* () {
    const lockfile = yield* carried("toolbelt", "Cargo.lock");
    const place = yield* home;
    const bayma = yield* place.serve({
      // A Cargo home of its own, which the payload alone seeds.
      env: {
        BAYMA_CACHE_DIR: `${place.directory}/cache`,
        CARGO_NET_OFFLINE: "true",
      },
    });
    const session = yield* bayma.create("rust");
    yield* session.run(`:lockfile ${lockfile}`);
    yield* session.run(':dep lru = "=0.18.1"');
    expect(
      yield* session.run("lru::LruCache::<u8, u8>::unbounded().len()"),
    ).toEqual({ status: "ok", result: "0" });
  }),
  TRIED,
);

/**
 * A registry, on this disk alone, of a crate whose version a lockfile names has since been yanked for
 * a newer one: what only a lockfile still resolves.
 */
const REGISTRY = `set -eu
export CARGO_HOME="$PWD/cargo-home" CARGO_REGISTRIES_LOCAL_INDEX="file://$PWD/index"
export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@example.test GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@example.test
mkdir -p dl index/pi/ck consumer/src
entry() {
  printf '{"name":"pick","vers":"%s","deps":[],"cksum":"%s","features":{},"yanked":%s}\\n' "$1" "$(sha256sum "dl/pick-$1.crate" | cut -d' ' -f1)" "$2"
}
for version in 1.0.0 1.1.0; do
  mkdir -p "pick-$version/src"
  printf '[package]\\nname = "pick"\\nversion = "%s"\\nedition = "2021"\\ndescription = "one"\\nlicense = "MIT"\\n' "$version" > "pick-$version/Cargo.toml"
  printf 'pub const VERSION: &str = "%s";\\n' "$version" > "pick-$version/src/lib.rs"
  (cd "pick-$version" && "$CARGO" package --quiet --no-verify --allow-dirty)
  cp "pick-$version/target/package/pick-$version.crate" dl/
done
printf '{"dl":"file://%s/dl/{crate}-{version}.crate"}\\n' "$PWD" > index/config.json
entry 1.0.0 false > index/pi/ck/pick
git -C index init --quiet
git -C index add --all
git -C index commit --quiet --message publish
printf '[package]\\nname = "consumer"\\nversion = "0.0.0"\\nedition = "2021"\\n[dependencies]\\npick = { version = "1", registry = "local" }\\n' > consumer/Cargo.toml
touch consumer/src/lib.rs
(cd consumer && "$CARGO" generate-lockfile --quiet)
{ entry 1.0.0 true; entry 1.1.0 false; } > index/pi/ck/pick
git -C index commit --quiet --all --message yank`;

slow(
  ":lockfile resolves what a Rust session depends on as a Cargo.lock has it, a yanked version too",
  WHY,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const place = yield* home;
    const said = yield* spawner.string(
      ChildProcess.make("sh", ["-c", REGISTRY], {
        cwd: place.directory,
        env: { CARGO: yield* carried("rust", "toolchain", "bin", "cargo") },
        extendEnv: true,
        stdin: "ignore",
      }),
      { includeStderr: true },
    );
    expect(said).toBe("");
    const bayma = yield* place.serve({
      env: {
        BAYMA_CACHE_DIR: `${place.directory}/cache`,
        CARGO_REGISTRIES_LOCAL_INDEX: `file://${place.directory}/index`,
      },
    });
    const depends = ':dep pick = { version = "1", registry = "local" }';
    const locked = yield* bayma.create("rust");
    const unlocked = yield* bayma.create("rust");
    const comes = [
      ...(yield* Effect.forEach(
        [
          ":lockfile absent.lock",
          ":lockfile consumer/Cargo.lock",
          depends,
          "pick::VERSION",
          ":lockfile",
        ],
        locked.run,
      )),
      ...(yield* Effect.forEach([depends, "pick::VERSION"], unlocked.run)),
    ];
    expect(transcript(place, comes)).toMatchInlineSnapshot(`
      "
      error; because "Failed to read lockfile absent.lock"
      ok; Lockfile: consumer/Cargo.lock

      ok
      ok; "1.0.0"
      ok; Lockfile: none

      ok
      ok; "1.1.0"
      "
    `);
  }),
  TRIED,
);

slow(
  "no session has the payload's own Python, or its libraries, in the way of another",
  WHY,
  Effect.gen(function* () {
    const of = JSON.stringify(yield* payload);
    expect(
      yield* talk("python", [
        `import contextvars, ctypes, decimal, lzma, os, sqlite3, ssl, zlib
[name for name in ("PYTHONHOME", "PYTHONPATH", "LD_LIBRARY_PATH") if ${of} in os.environ.get(name, "")]`,
      ]),
    ).toBe("\nok; []\n");
    expect(
      yield* talk("bun", [
        `["PYTHONHOME", "LD_LIBRARY_PATH"].filter((name) => process.env[name]?.includes(${of}))`,
      ]),
    ).toBe("\nok; []\n");
  }),
  TRIED,
);

slow(
  "C# reads a project through Roslyn's workspaces, which the toolbelt holds",
  WHY,
  Effect.gen(function* () {
    const dotnet = yield* carried("toolbelt", "dotnet");
    const references = [
      "",
      ".CSharp",
      ".Workspaces",
      ".CSharp.Workspaces",
      ".Workspaces.MSBuild",
    ].map((name) => `#r "${dotnet}/Microsoft.CodeAnalysis${name}.dll"`);
    expect(
      yield* talk(
        "dotnet-script",
        [
          `${references.join("\n")}
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Formatting;
using Microsoft.CodeAnalysis.FindSymbols;
using Microsoft.CodeAnalysis.Host.Mef;
using Microsoft.CodeAnalysis.MSBuild;
var workspace = MSBuildWorkspace.Create(MefHostServices.Create(new[] { typeof(Workspace).Assembly, typeof(CSharpFormattingOptions).Assembly, typeof(MSBuildWorkspace).Assembly }));
var project = await workspace.OpenProjectAsync(Path.GetFullPath("Ledger.csproj"));
var compilation = (await project.GetCompilationAsync())!;
var ledger = compilation.GetTypeByMetadataName("Accounts.ILedger")!;
var callers = await SymbolFinder.FindCallersAsync(ledger.GetMembers("Record").Single(), workspace.CurrentSolution);
var implementations = await SymbolFinder.FindImplementationsAsync(ledger, workspace.CurrentSolution);
new {
  Errors = compilation.GetDiagnostics().Count(d => d.Severity == DiagnosticSeverity.Error),
  Documented = ledger.GetDocumentationCommentXml()!.Contains("A running balance"),
  Callers = callers.Select(c => c.CallingSymbol.ToDisplayString()).ToArray(),
  Implementations = implementations.Select(i => i.ToDisplayString()).ToArray(),
}`,
        ],
        {
          files: {
            "Ledger.csproj":
              '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>',
            "Ledger.cs": `namespace Accounts;
/// <summary>A running balance.</summary>
public interface ILedger { void Record(decimal amount); }
public sealed class Ledger : ILedger {
  private readonly List<decimal> entries = new();
  public void Record(decimal amount) => entries.Add(amount);
}
public static class Usage { public static void Run(ILedger l) => l.Record(5m); }
`,
          },
        },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok; { Errors = 0, Documented = true, Callers = string[1] { "Accounts.Usage.Run(Accounts.ILedger)" }, Implementations = string[1] { "Accounts.Ledger" } }
      "
    `);
  }),
  TRIED,
);

/** Reads `file` of a project through libclang, as the one that runs the session, which `host` names. */
const probe = (host: string, file: string) => `#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <clang-c/Index.h>
#include <clang-c/CXCompilationDatabase.h>

static enum CXChildVisitResult told(CXCursor cursor, CXCursor parent, CXClientData data) {
  if (clang_Location_isInSystemHeader(clang_getCursorLocation(cursor))) return CXChildVisit_Continue;
  if (clang_isDeclaration(clang_getCursorKind(cursor))) {
    CXString usr = clang_getCursorUSR(cursor);
    puts(clang_getCString(usr));
    clang_disposeString(usr);
  }
  return CXChildVisit_Recurse;
}

static int inspect(void) {
  CXCompilationDatabase_Error error;
  CXCompilationDatabase db = clang_CompilationDatabase_fromDirectory(".", &error);
  CXCompileCommands commands = clang_CompilationDatabase_getCompileCommands(db, ${JSON.stringify(file)});
  CXCompileCommand command = clang_CompileCommands_getCommand(commands, 0);
  unsigned argc = clang_CompileCommand_getNumArgs(command);
  const char *argv[32];
  CXString owned[32];
  argv[0] = getenv("${host}");
  for (unsigned i = 1; i < argc && i < 32; i++) {
    owned[i] = clang_CompileCommand_getArg(command, i);
    argv[i] = clang_getCString(owned[i]);
  }
  CXTranslationUnit unit = 0;
  clang_parseTranslationUnit2FullArgv(clang_createIndex(0, 0), 0, argv, (int)argc, 0, 0, CXTranslationUnit_None, &unit);
  unsigned errors = 0;
  for (unsigned i = 0; i < clang_getNumDiagnostics(unit); i++) {
    CXDiagnostic d = clang_getDiagnostic(unit, i);
    if (clang_getDiagnosticSeverity(d) >= CXDiagnostic_Error) errors++;
    clang_disposeDiagnostic(d);
  }
  printf("%u errors\\n", errors);
  clang_visitChildren(clang_getTranslationUnitCursor(unit), told, 0);
  return 0;
}

inspect();`;

slow(
  "C and C++ read a project through the libclang that runs them",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    const { directory } = place;
    yield* put(place, {
      "queue.h":
        "#include <stddef.h>\nstruct queue { int *items; size_t head, tail; };\nint queue_pop(struct queue *q);\n",
      "queue.c":
        '#include "queue.h"\nint queue_pop(struct queue *q) { return q->items[q->head++]; }\n',
      "shapes.cpp": `#include <string>
namespace geometry {
struct Shape { virtual ~Shape() = default; virtual double area() const = 0; };
struct Circle : Shape { double area() const override { return 3.0; } std::string name; };
}
`,
      // A build writes its compilation database with absolute directories.
      "compile_commands.json": JSON.stringify([
        { directory, file: "queue.c", arguments: ["clang", "-c", "queue.c"] },
        {
          directory,
          file: "shapes.cpp",
          arguments: [
            "clang++",
            "-std=c++23",
            "-stdlib=libc++",
            "-c",
            "shapes.cpp",
          ],
        },
      ]),
    });
    const bayma = yield* place.serve();
    const c = yield* bayma.create("c");
    const cpp = yield* bayma.create("cpp");
    const comes = [
      yield* c.run(probe("BAYMA_C_HOST_BIN", `${directory}/queue.c`)),
      yield* cpp.run(probe("BAYMA_CPP_HOST_BIN", `${directory}/shapes.cpp`)),
    ];
    expect(transcript(place, comes)).toMatchInlineSnapshot(`
      "
      ok; stdout "0 errors\\nc:@S@queue\\nc:@S@queue@FI@items\\nc:@S@queue@FI@head\\nc:@S@queue@FI@tail\\nc:@F@queue_pop\\nc:queue.h@83@F@queue_pop@q\\nc:@F@queue_pop\\nc:queue.c@33@F@queue_pop@q\\n"
      ok; stdout "0 errors\\nc:@N@geometry\\nc:@N@geometry@S@Shape\\nc:@N@geometry@S@Shape@F@~Shape#\\nc:@N@geometry@S@Shape@F@area#1\\nc:@N@geometry@S@Circle\\nc:@N@geometry@S@Circle@F@area#1\\nc:@N@geometry@S@Circle@FI@name\\n"
      "
    `);
  }),
  TRIED,
);

slow(
  "Lean reads its environment, and what of it the toolchain's own references name",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("lean", [
        `import Lean
open Lean Meta

#eval show MetaM Unit from do
  let info ← getConstInfo \`\`List.map
  let doc ← findDocString? (← getEnv) \`\`List.map
  IO.println s!"type {← ppExpr info.type}"
  IO.println s!"documented {doc.isSome}"
  let ilean ← Lean.Server.Ilean.load ((← findSysroot) / "lib" / "lean" / "Init" / "Data" / "List" / "Basic.ilean")
  let mut uses := 0
  for (ident, info) in ilean.references do
    if let .const _ name := ident then if name == "List.map" then uses := uses + info.usages.size
  IO.println s!"used {decide (uses > 0)}"`,
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok; type {α : Type u_1} → {β : Type u_2} → (α → β) → List α → List β
      documented true
      used true
      "
    `);
  }),
  TRIED,
);

slow(
  "Go checks the types of a module's package with its standard library, from any cell",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk(
        "go",
        [
          `import (
	"go/ast"
	"go/build"
	"go/doc"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"path/filepath"
)

func inspect(dir string) (*types.Package, *doc.Package, error) {
	fset := token.NewFileSet()
	pkg, err := build.ImportDir(dir, 0)
	if err != nil {
		return nil, nil, err
	}
	var files []*ast.File
	for _, name := range pkg.GoFiles {
		file, err := parser.ParseFile(fset, filepath.Join(dir, name), nil, parser.ParseComments)
		if err != nil {
			return nil, nil, err
		}
		files = append(files, file)
	}
	checked, err := (&types.Config{Importer: importer.ForCompiler(fset, "source", nil)}).Check(pkg.ImportPath, fset, files, nil)
	if err != nil {
		return nil, nil, err
	}
	docs, err := doc.NewFromFiles(fset, files, pkg.ImportPath)
	return checked, docs, err
}`,
          `checked, docs, err := inspect(".")
if err != nil {
	panic(err)
}
record, _, _ := types.LookupFieldOrMethod(types.NewPointer(checked.Scope().Lookup("Ledger").Type()), true, checked, "Record")
[]string{docs.Doc, record.Type().String(), checked.Scope().Lookup("ErrEmpty").Type().String()}`,
        ],
        {
          files: {
            "go.mod": "module ledger\n\ngo 1.26\n",
            "ledger.go": `// Package ledger keeps a running balance.
package ledger

import "errors"

// ErrEmpty is the error of a ledger with nothing recorded.
var ErrEmpty = errors.New("empty")

// A Ledger records amounts.
type Ledger struct{ entries []int }

// Record adds an amount.
func (l *Ledger) Record(amount int) { l.entries = append(l.entries, amount) }
`,
          },
        },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; [Package ledger keeps a running balance.
       func(amount int) error]
      "
    `);
  }),
  TRIED,
);
