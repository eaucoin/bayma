/** What a Go session does of its own. */
import { expect, slow } from "@bayma/testing";
import { home, told, TRIED } from "@bayma/trial";
import { Effect, FileSystem, Schedule } from "effect";

import { talk } from "./talk.ts";

const WHY = "its sessions are run";

slow(
  "a session is one package that grows a cell at a time, and a name declared again is the new one",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("go", [
        [
          "type tally struct{ n int }",
          "",
          "func (t *tally) add() { t.n++ }",
          "",
          "count := &tally{}",
          "count.add()",
        ].join("\n"),
        ["count.add()", "count.n"].join("\n"),
        'import "strings"',
        'strings.ToUpper("later")',
        "count.missing",
        "count.n",
        "undefined_name + 1",
        ["count.add()", 'panic("boom")'].join("\n"),
        "count.n",
        'count := "replaced"',
        "count + count",
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; 2
      ok
      ok; LATER
      error; because "count.missing undefined (type *tally has no field or method missing)"
      ok; 2
      error; because "undefined: undefined_name"
      error; because "panic: boom"
      ok; 3
      ok
      ok; replacedreplaced
      "
    `);
  }),
  TRIED,
);

slow(
  "what is written while no cell runs is no later cell's",
  WHY,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const place = yield* home;
    const bayma = yield* place.serve();
    const session = yield* bayma.create("go");
    const first = yield* session.run(`import (
	"fmt"
	"os"
	"time"
)
go func() {
	for {
		if _, err := os.Stat("asked"); err == nil {
			break
		}
		time.Sleep(time.Millisecond)
	}
	fmt.Println("late")
	os.WriteFile("said", nil, 0o644)
}()`);
    yield* fs.writeFileString(`${place.directory}/asked`, "");
    yield* fs.exists(`${place.directory}/said`).pipe(
      Effect.repeat({
        until: (said) => said,
        schedule: Schedule.spaced("10 millis"),
      }),
    );
    const next = yield* session.run('fmt.Println("next")');
    expect([first, next].map(told)).toEqual([
      "ok",
      'ok; 5, <nil>; stdout "next\\n"',
    ]);
  }),
  TRIED,
);

slow(
  "a field of a later cell's reach stays out of JSON",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("go", [
        [
          'import "encoding/json"',
          "type point struct {",
          "\tName   string",
          "\tsecret int",
          "}",
          'v := point{"a", 1}',
        ].join("\n"),
        ["data, _ := json.Marshal(v)", "string(data)"].join("\n"),
        "v.secret",
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; {"Name":"a"}
      ok; 1
      "
    `);
  }),
  TRIED,
);
