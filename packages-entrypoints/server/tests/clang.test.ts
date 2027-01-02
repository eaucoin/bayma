/** What C and C++ sessions do of their own. */
import { expect, slow } from "@bayma/testing";
import { home, TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { BUILT, library } from "./libraries.ts";
import { lasting, put, talk, transcript } from "./talk.ts";

const WHY = "its sessions are run";

slow(
  "a C++ value is shown by what it holds, by its own operator<<, or by its type and where it is",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("cpp", [
        [
          "#include <map>",
          "#include <ostream>",
          "#include <string>",
          "#include <vector>",
        ].join("\n"),
        ["std::vector<int> values{1, 2, 3};", "values"].join("\n"),
        'std::string("say \\"hi\\"")',
        'std::map<std::string, int>{{"a", 1}}',
        [
          "struct Point { int x, y; };",
          "std::ostream &operator<<(std::ostream &out, const Point &p) {",
          '  return out << "(" << p.x << ", " << p.y << ")";',
          "}",
        ].join("\n"),
        "Point{1, 2}",
        'std::map<std::string, std::vector<int>>{{"name", {2, 4, 6}}}',
        "values.size()",
        ["struct Opaque { int hidden; };", "static Opaque opaque{7};"].join(
          "\n",
        ),
        "opaque",
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; [1, 2, 3]
      ok; "say \\"hi\\""
      ok; {"a": 1}
      ok
      ok; (1, 2)
      ok; {"name": [2, 4, 6]}
      ok; 3
      ok
      ok; (Opaque) @<where>
      "
    `);
  }),
  TRIED,
);

const SHAPES_H = `#pragma once
#include <exception>
#include <string>
namespace shapes {
struct Shape {
  virtual ~Shape();
};
template <class T> struct Box : Shape {
  T value;
  explicit Box(T value) : value(value) {}
};
template <class T> struct Failure : std::exception {
  T code;
  explicit Failure(T code) : code(code) {}
  const char *what() const noexcept override { return "shapes"; }
};
int unbox(const Shape &shape);
void fail(int code);
extern thread_local int calls;
inline int bump() { return ++calls; }
int callsSeen();
std::string color(int code);
} // namespace shapes
`;

const SHAPES_CPP = `#include <shapes.h>
std::string colorName(int code);
namespace shapes {
Shape::~Shape() = default;
int unbox(const Shape &shape) {
  auto *box = dynamic_cast<const Box<int> *>(&shape);
  return box ? box->value : -1;
}
void fail(int code) { throw Failure<int>(code); }
thread_local int calls = 0;
int callsSeen() { return calls; }
std::string color(int code) { return colorName(code); }
} // namespace shapes
`;

const ONCE_H = `#pragma once
#include <mutex>
#include <string>
#include <vector>
namespace once {
inline std::once_flag &flag() {
  static std::once_flag flag;
  return flag;
}
int ran();
std::string joined(const std::vector<std::string> &words);
} // namespace once
`;

const ONCE_CPP = `#include <once.h>
namespace once {
static int count = 0;
int ran() {
  std::call_once(flag(), [] { ++count; });
  return count;
}
std::string joined(const std::vector<std::string> &words) {
  std::string out;
  for (const auto &word : words) out += word;
  return out;
}
} // namespace once
`;

const UNDONE = [
  "int kept = 42;",
  "int broken = nope;",
  "kept",
  "long f(long x) { return x + 1; }\nstruct pair;",
  "long f(long x) { return x + 2; }",
  "f(1)",
  "long f(long x) { return x + 3; }",
  "f(1)",
  "struct pair { int a; };\nint broken = nope;",
  "struct pair { int a; int b; };\nstruct pair both = {1, 2};",
  "both.b",
  "int missing(void);\nint (*value)(void) = missing;",
  "int value = 3;\nvalue",
  "kept",
];

slow(
  "a C cell that fails is undone, whether it does not compile or does not link, and what it declared again is as it was",
  WHY,
  Effect.gen(function* () {
    expect(yield* talk("c", [...UNDONE])).toMatchInlineSnapshot(`
      "
      ok
      error; because "input_line_3:1:14: error: use of undeclared identifier 'nope'\\n    1 | int broken = nope;\\n      |              ^~~~"
      ok; 42
      ok
      error; because "input_line_7:1:6: error: redefinition of 'f'\\n    1 | long f(long x) { return x + 2; }\\n      |      ^\\ninput_line_6:1:6: note: previous definition is here\\n    1 | long f(long x) { return x + 1; }\\n      |      ^"
      ok; 2
      error; because "input_line_10:1:6: error: redefinition of 'f'\\n    1 | long f(long x) { return x + 3; }\\n      |      ^\\ninput_line_6:1:6: note: previous definition is here\\n    1 | long f(long x) { return x + 1; }\\n      |      ^"
      ok; 2
      error; because "input_line_13:2:14: error: use of undeclared identifier 'nope'\\n    2 | int broken = nope;\\n      |              ^~~~"
      ok
      ok; 2
      error; because "the cell uses what nothing defines: missing"
      ok; 3
      ok; 42
      "
    `);
  }),
  TRIED,
);

slow(
  "so is a C++ cell",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("cpp", [
        ...UNDONE,
        ["long called = f(1);", "called"].join("\n"),
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok
      error; because "input_line_2:1:14: error: use of undeclared identifier 'nope'\\n    1 | int broken = nope;\\n      |              ^~~~"
      ok; 42
      ok
      error; because "input_line_6:1:6: error: redefinition of 'f'\\n    1 | long f(long x) { return x + 2; }\\n      |      ^\\ninput_line_5:1:6: note: previous definition is here\\n    1 | long f(long x) { return x + 1; }\\n      |      ^"
      ok; 2
      error; because "input_line_9:1:6: error: redefinition of 'f'\\n    1 | long f(long x) { return x + 3; }\\n      |      ^\\ninput_line_5:1:6: note: previous definition is here\\n    1 | long f(long x) { return x + 1; }\\n      |      ^"
      ok; 2
      error; because "input_line_12:2:14: error: use of undeclared identifier 'nope'\\n    2 | int broken = nope;\\n      |              ^~~~"
      ok
      ok; 2
      error; because "the cell uses what nothing defines: missing()"
      ok; 3
      ok; 42
      ok; 2
      "
    `);
  }),
  TRIED,
);

slow(
  "a failed C++ cell's own code and macros are undone, but not the headers that parsed, and one that did not may be read again",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    yield* put(place, {
      "once.h": "#pragma once\nstruct Once { int value = 9; };\n",
      "guarded.h":
        "#ifndef GUARDED_H\n#define GUARDED_H\nstruct Guarded { int value = 11; };\n#endif\n",
      "colors.h":
        "#ifndef COLORS_H\n#define COLORS_H\nenum color { RED, GREEN, BLUE };\n#endif\n",
      "broken.h": "int broken() { return nope; }\n",
    });
    const bayma = yield* place.serve();
    const session = yield* bayma.create("cpp");
    const comes = yield* Effect.forEach(
      [
        `#include <vector>
#include "once.h"
#include "guarded.h"
#include "colors.h"
#define LIMIT 5
struct Item { int value; };
enum shade { LIGHT, DARK };
std::vector<Item> items{{1}, {2}};
int broken = nope;`,
        `#include <vector>
#include "once.h"
#include "guarded.h"
#ifdef LIMIT
int limit = LIMIT;
#else
int limit = -1;
#endif
struct Item { int value; };
enum shade { LIGHT, DARK };
std::vector<Item> items{{3}, {4}};
std::to_string(Once{}.value) + " " + std::to_string(Guarded{}.value) + " " + std::to_string(limit) + " " + std::to_string(items.size()) + " " + std::to_string(int(BLUE) + DARK)`,
        '#include "broken.h"',
      ],
      session.run,
    );
    yield* put(place, { "broken.h": "int broken() { return 4; }\n" });
    const mended = yield* session.run('#include "broken.h"\nbroken()');
    expect(transcript(place, [...comes, mended])).toMatchInlineSnapshot(`
      "
      error; because "input_line_1:9:14: error: use of undeclared identifier 'nope'\\n    9 | int broken = nope;\\n      |              ^~~~"
      ok; "9 11 -1 2 3"
      error; because "In file included from input_line_4:1:\\n./broken.h:1:23: error: use of undeclared identifier 'nope'\\n    1 | int broken() { return nope; }\\n      |                       ^~~~"
      ok; 4
      "
    `);
    // C undoes all of it, its headers' enumerations too, which are declared anew.
    const c = yield* bayma.create("c");
    yield* c.run('#include "colors.h"\nint broken = nope;');
    expect(yield* c.run('#include "colors.h"\nGREEN')).toEqual({
      status: "ok",
      result: "1",
    });
  }),
  TRIED,
);

slow(
  "what a failed C++ cell had instantiated, before its error or after it, the cells after it can use",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("cpp", [
        [
          "#include <vector>",
          "template <class T> T twice(T value) { return value * 2; }",
          "template <class T> auto halved(T value) { return value / 2; }",
          "template <class T> constexpr T tripled(T value) { return value * 3; }",
          "template <class T> struct Counter {",
          "  static T start;",
          "  T add(T value) { return start + value; }",
          "};",
          "template <class T> T Counter<T>::start = T(11);",
          "template <class T> T zero = T();",
          "struct Base {",
          "  virtual int sides() = 0;",
          "  virtual ~Base() = default;",
          "};",
          "template <class T> struct Shape : Base {",
          "  int sides() override { return 3; }",
          "};",
        ].join("\n"),
        [
          "#include <optional>",
          "std::vector<double> samples;",
          "samples.push_back(1.5);",
          "int used = twice(3) + halved(8) + Counter<int>::start + Counter<int>().add(1) +",
          "           zero<int> + std::optional<int>(4).value_or(0);",
          "Shape<int> shape;",
          "sampels.size();",
        ].join("\n"),
        [
          "#include <optional>",
          "std::vector<double> samples;",
          "samples.push_back(1.5);",
          "Base *shape = new Shape<int>();",
          "int(samples.size()) + twice(3) + halved(8) + Counter<int>::start + Counter<int>().add(1) +",
          "    zero<int> + std::optional<int>(4).value_or(0) + shape->sides()",
        ].join("\n"),
        [
          "nowhere;",
          "std::vector<float> floats;",
          "floats.push_back(2.5f);",
          "long used = twice(5L) + halved(8L) + tripled(2L) + Counter<long>::start +",
          "            Counter<long>().add(1) + zero<long>;",
          "Shape<long> late;",
        ].join("\n"),
        [
          "std::vector<float> floats;",
          "floats.push_back(2.5f);",
          "Base *late = new Shape<long>();",
          "long(floats.size()) + twice(5L) + halved(8L) + tripled(2L) + Counter<long>::start +",
          "    Counter<long>().add(1) + zero<long> + late->sides()",
        ].join("\n"),
        [
          "unsigned asked = twice(4u) + Counter<unsigned>::start;",
          "Shape<unsigned> stopped;",
          '#include "missing.h"',
        ].join("\n"),
        [
          "Base *stopped = new Shape<unsigned>();",
          "twice(4u) + Counter<unsigned>::start + stopped->sides()",
        ].join("\n"),
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok
      error; because "input_line_2:7:1: error: use of undeclared identifier 'sampels'\\n    7 | sampels.size();\\n      | ^~~~~~~"
      ok; 41
      error; because "input_line_5:1:1: error: use of undeclared identifier 'nowhere'\\n    1 | nowhere;\\n      | ^~~~~~~"
      ok; 47
      error; because "input_line_8:3:10: fatal error: 'missing.h' file not found\\n    3 | #include \\"missing.h\\"\\n      |          ^~~~~~~~~~~"
      ok; 22
      "
    `);
  }),
  TRIED,
);

slow(
  "a cell that ends its process says how, and the session goes on without what it held",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("cpp", [
        ["int kept = 1;", "int *nothing = nullptr;", "*nothing = 1;"].join(
          "\n",
        ),
        "40 + 2",
        ["#include <stdexcept>", 'throw std::runtime_error("escaped");'].join(
          "\n",
        ),
        "40 + 2",
        ["#include <cstdlib>", "std::exit(3);"].join("\n"),
        "kept",
      ]),
    ).toMatchInlineSnapshot(`
      "
      error; because "The cell was ended by signal 11 (Segmentation fault).\\nThe session's state was lost; it continues in a fresh interpreter."
      ok; 42
      error; because "uncaught exception: escaped\\nThe session's state was lost; it continues in a fresh interpreter."
      ok; 42
      error; because "The cell ended the process with exit status 3.\\nThe session's state was lost; it continues in a fresh interpreter."
      error; because "input_line_1:1:1: error: use of undeclared identifier 'kept'\\n    1 | kept\\n      | ^~~~"
      "
    `);
  }),
  TRIED,
);

const FLAGS = {
  files: {
    "include/greeting.h":
      "inline const char *greeting() { return GREETING; }\n",
    "compile_flags.txt":
      '-I\ninclude\n-DGREETING="hello"\n-std=c++17\n-std=c17\n',
  },
};

slow(
  "compile_flags.txt says where a session's headers are, what is defined, and each language's standard",
  WHY,
  Effect.gen(function* () {
    // Numbers are shown without std::format, which C++17 lacks.
    expect(
      yield* talk(
        "cpp",
        ["#include <greeting.h>\ngreeting()", "__cplusplus", "1.0 / 3"],
        FLAGS,
      ),
    ).toMatchInlineSnapshot(`
      "
      ok; "hello"
      ok; 201703
      ok; 0.3333333333333333
      "
    `);
    expect(yield* talk("c", ["__STDC_VERSION__"], FLAGS)).toBe(
      "\nok; 201710\n",
    );
  }),
  TRIED,
);

slow(
  "a library that compile_flags.txt names and that cannot be loaded keeps the session from starting",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    yield* put(place, { "compile_flags.txt": "-lnowhere\n" });
    const bayma = yield* place.serve();
    const refused = yield* Effect.flip(bayma.create("cpp"));
    expect(lasting(place, refused.said)).toMatchInlineSnapshot(`
      "transport session <session> exited unexpectedly (code=3, signal=none)
      bayma-cpp-host: compile_flags.txt: cannot load -lnowhere: libnowhere.so: cannot open shared object file: No such file or directory"
    `);
  }),
  TRIED,
);

slow(
  "a cell and a library it loads share types, exceptions and thread-locals, and the library finds what it needs",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    yield* put(place, {
      "include/shapes.h": SHAPES_H,
      "shapes.cpp": SHAPES_CPP,
      "color.cpp":
        '#include <string>\nstd::string colorName(int code) { return code == 1 ? "red" : "blue"; }\n',
      "compile_flags.txt": "-isystem\ninclude\n-Llib\n-lshapes\n",
      "lib/.keep": "",
    });
    yield* library(place.directory, "libcolor.so", "color.cpp");
    yield* library(place.directory, "libshapes.so", "shapes.cpp", {
      needs: ["libcolor.so"],
    });
    const session = yield* (yield* place.serve()).create("cpp");
    const comes = yield* Effect.forEach(
      [
        "#include <shapes.h>\n#include <thread>",
        "shapes::unbox(shapes::Box<int>(42))",
        `std::string caught = "nothing";
try {
  shapes::fail(7);
} catch (const shapes::Failure<int> &failure) {
  caught = "Failure<int> " + std::to_string(failure.code);
}
caught`,
        `int elsewhere() {
  int seen = 0;
  std::thread([&] {
    shapes::bump();
    seen = shapes::callsSeen();
  }).join();
  return seen;
}`,
        `shapes::bump();
shapes::bump();
std::to_string(shapes::callsSeen()) + " " + std::to_string(elsewhere())`,
        "shapes::color(1)",
      ],
      session.run,
    );
    expect(transcript(place, comes)).toBe(
      '\nok\nok; 42\nok; "Failure<int> 7"\nok\nok; "2 1"\nok; "red"\n',
    );
  }),
  BUILT,
);

slow(
  "a session may use libstdc++, as a distribution's libraries do, its once_flag one with theirs",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    yield* put(place, {
      "include/once.h": ONCE_H,
      "once.cpp": ONCE_CPP,
      "compile_flags.txt":
        "-stdlib=libstdc++\n-isystem\ninclude\n-Llib\n-lonce\n",
      "lib/.keep": "",
    });
    yield* library(place.directory, "libonce.so", "once.cpp", {
      stdlib: "libstdc++",
    });
    const session = yield* (yield* place.serve()).create("cpp");
    const comes = yield* Effect.forEach(
      [
        `#include <once.h>
int alsoRan() {
  static int count = 0;
  std::call_once(once::flag(), [] { ++count; });
  return count;
}`,
        'std::to_string(once::ran()) + " " + std::to_string(alsoRan())',
        'once::joined({"lib", "stdc++"})',
      ],
      session.run,
    );
    expect(transcript(place, comes)).toBe('\nok\nok; "1 0"\nok; "libstdc++"\n');
  }),
  BUILT,
);
