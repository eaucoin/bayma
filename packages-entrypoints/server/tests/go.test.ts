/** What a Go session does of its own. */
import { expect, slow } from "@bayma/testing";
import { TRIED } from "@bayma/trial";
import { Effect } from "effect";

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
  "what is written while no cell runs is no later cell's, and a field of a later cell's reach stays out of JSON",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("go", [
        [
          "import (",
          '	"encoding/json"',
          '	"fmt"',
          '	"time"',
          ")",
          "go func() {",
          "\ttime.Sleep(300 * time.Millisecond)",
          '	fmt.Println("late")',
          "}()",
        ].join("\n"),
        "time.Sleep(time.Nanosecond)",
        [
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
      ok; stdout "late\\n"
      ok
      ok
      ok; {"Name":"a"}
      ok; 1
      "
    `);
  }),
  TRIED,
);
