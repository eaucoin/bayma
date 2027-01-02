/** What a C# session does of its own. */
import { expect, slow } from "@bayma/testing";
import { home, TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { talk } from "./talk.ts";

const WHY = "its sessions are run";

slow(
  "each cell is one submission to Roslyn, whatever bayma does around it, as each costs more the more there are",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("dotnet-script", [
        [
          "using System.Linq;",
          "int before = AppDomain.CurrentDomain.GetAssemblies().Length;",
        ].join("\n"),
        "AppDomain.CurrentDomain.GetAssemblies().Length - before",
        "AppDomain.CurrentDomain.GetAssemblies().Length - before",
        "AppDomain.CurrentDomain.GetAssemblies().Length - before",
        "AppDomain.CurrentDomain.GetAssemblies().Length - before",
        "AppDomain.CurrentDomain.GetAssemblies().Length - before",
        'Console.WriteLine("out"); bayma_write_checkpoint(42)',
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; 3
      ok; 4
      ok; 5
      ok; 6
      ok; 7
      ok; 42; stdout "out\\n"
      "
    `);
  }),
  TRIED,
);

slow(
  "a cell may leave out its semicolons, and its last value is shown by what it holds",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("dotnet-script", [
        "Enumerable.Range(1, 3).Select(x => x * 2).ToArray()",
        [
          "var doubled = Enumerable.Range(1, 3).Select(x => x * 2).ToArray()",
          "doubled",
        ].join("\n"),
        [
          'Console.WriteLine("formatted {0} {1}", 42, "value")',
          'System.Console.Error.WriteLine("err")',
          "(42, new[] { 2, 4, 6 })",
        ].join("\n"),
        [
          "var before = 41",
          'throw new InvalidOperationException("after one without");',
        ].join("\n"),
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok; int[3] { 2, 4, 6 }
      ok; int[3] { 2, 4, 6 }
      ok; (42, int[3] { 2, 4, 6 }); stdout "formatted 42 value\\n"; stderr "err\\n"
      error; because "System.InvalidOperationException: after one without"
      "
    `);
  }),
  TRIED,
);

slow(
  "the first session of a machine without a network starts",
  WHY,
  Effect.gen(function* () {
    // Nothing listens on port 1: whatever asks the package server fails.
    const nowhere = "http://127.0.0.1:1";
    const place = yield* home;
    const bayma = yield* place.serve({
      env: {
        BAYMA_CACHE_DIR: `${place.directory}/cache`,
        NUGET_PACKAGES: `${place.directory}/packages`,
        HTTP_PROXY: nowhere,
        HTTPS_PROXY: nowhere,
        http_proxy: nowhere,
        https_proxy: nowhere,
      },
    });
    const session = yield* bayma.create("dotnet-script");
    expect(yield* session.run("40 + 2")).toEqual({
      status: "ok",
      result: "42",
    });
  }),
  TRIED,
);
