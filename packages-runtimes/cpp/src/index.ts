/** C and C++, which bayma-cpp-host evaluates, each session's in the language that it is told. */
import {
  checkpointJson,
  execute,
  type Language,
  PROMPT,
  PROMPT_LINE,
  SPEC_VERSION,
} from "@bayma/languages";
import { JSON_CODEC } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { Effect, Option } from "effect";

/** What both are told of, after each language's first sentence. */
const SHARED = [
  "Clang's incremental Interpreter (clang-repl) compiles each exec and runs it in the session's process, so definitions, variables, and #includes persist across execs.",
  "A trailing expression without a semicolon is the exec's result.",
  "Quoted #include paths resolve from the session working directory.",
  "A compile_flags.txt there, one argument per line as clangd reads it, sets the session's compiler arguments (such as -I, -isystem, -D, and -std=) and loads its libraries (-L and -l, or a library's path), each with the libraries it needs from those directories.",
  "Checkpointed recovery preserves only JSON text written with bayma_write_checkpoint(json) and read with bayma_read_checkpoint().",
  "bayma_display_image(data, size) or bayma_display_image_file(path) shows the model a PNG, JPEG, GIF, or WebP image when the cell ends.",
].join(" ");

const FAILURES =
  "the exec ends with an error and the session continues in a fresh interpreter, keeping its checkpoint but losing its definitions and values; an interrupt does the same. Output written by threads after an exec returns is discarded, and interactive stdin is unavailable.";

/** What the two have alike: the host, which `host` names, is told which of them it is to evaluate. */
const evaluated = (id: "c" | "cpp", language: string, host: string) =>
  ({
    checkpointCodecs: [JSON_CODEC],
    keepsOfEachCell: Option.none(),
    probe: "40 + 2",
    prompts: [PROMPT],
    submit: Effect.fnUntraced(function* (running, files, prefix) {
      const submission = {
        schema_version: SPEC_VERSION,
        event_prefix: prefix,
        code: running.code,
        durability_mode: running.durabilityMode,
        checkpoint_json: yield* checkpointJson("C and C++", running),
      };
      return yield* execute(files, submission);
    }),
    profile: {
      command: Effect.fnUntraced(function* () {
        const { value } = yield* (yield* Payload).supplied(id);
        return {
          file: yield* value(host),
          args: [`--language=${language}`],
          env: {},
        };
      }),
      prompt: PROMPT_LINE,
      // What was compiled as it was needed cannot be interrupted safely: the host is replaced, and
      // whatever a cell started goes with it, being of its process group.
      interrupt: "recycle",
      snapshots: true,
    },
  }) satisfies Partial<Language>;

export const c: Language = {
  ...evaluated("c", "c", "BAYMA_C_HOST_BIN"),
  runtimeId: "c",
  displayName: "C",
  heading: "C",
  description: `C23, or another standard with -std=. ${SHARED} An exec that fails to compile or link is undone entirely, the headers it included among them, which the next cell to use them must include again. If an exec crashes the process or exits, ${FAILURES}`,
};

export const cpp: Language = {
  ...evaluated("cpp", "c++", "BAYMA_CPP_HOST_BIN"),
  runtimeId: "cpp",
  displayName: "C++",
  heading: "C++",
  description: `C++23 with libc++, or from C++17 on with -std=; -stdlib=libstdc++ uses GCC's libstdc++, as a distribution's C++ libraries do. ${SHARED} An exec that fails to compile or link is undone, but for the headers it included that parsed, which stay included; a header that failed is read again when next included. Cells share what loaded libraries define, as a linked program would: template instantiations, type_info, and thread-local variables among them. Results print their contents when std::format can format them (numbers, strings, standard containers, pairs, and tuples, with libc++ in C++23), and otherwise when they are numbers, strings, or enumerations or have an operator<<. Clang's Interpreter cannot name a lambda written in a statement at a cell's top level, as a call's argument or in a block, if, or loop, and may crash the session on one; write the lambda as a top-level variable's initializer, or inside a function. If an exec crashes the process, throws an uncaught exception, or exits, ${FAILURES}`,
};
