/**
 * What a runtime must do to be one of bayma's: the same things asked of each, in its own language,
 * of the server as it ships.
 */
import { CELLS, PIXEL } from "@bayma/recording";
import { expect } from "@bayma/testing";
import { home, read, type Session, told } from "@bayma/trial";
import { Effect, FileSystem, Path, Schema } from "effect";

/** What each runtime is asked besides what the recording asks of it. */
export interface More {
  /** A cell of several lines, whose result is BAYMA. */
  readonly lines: string;
  /** Waits for what another thread, task or timer does, whose result is 42. */
  readonly waits: string;
  /** Files of a project, and the cells that use them, the last one's result 42. */
  readonly project: Readonly<Record<string, string>>;
  readonly uses: ReadonlyArray<string>;
  /** A value with a name and a list, as the runtime shows it. */
  readonly shows: string;
  /** Writes a character's bytes apart. */
  readonly splits: string;
  /** Writes more than is told at once, and results in 42. */
  readonly floods: string;
  /** Shows the image at `path` from its file, and then from its bytes. */
  readonly images: (path: string) => string;
  /** Commits a checkpoint that reads 42, and then fails. */
  readonly commitsAndFails: string;
  /** Ends its process, and crashes it. */
  readonly exits: string;
  readonly crashes: string;
  /** Computes without end. */
  readonly spins: string;
}

const Execution = Schema.fromJsonString(
  Schema.Struct({
    exec: Schema.Struct({
      status: Schema.String,
      interruptionReason: Schema.optionalKey(Schema.String),
    }),
  }),
);
const Committed = Schema.fromJsonString(
  Schema.Struct({ codecId: Schema.String, payloadKind: Schema.String }),
);

/** The line of what a cell said of its failure that names it: Python's traceback ends in it. */
const briefly = (text: string): string => {
  const lines = text.trim().split("\n");
  return lines.at(text.startsWith("Traceback") ? -1 : 0) ?? "";
};

/** `text` without what is one run's own. */
const lasting = (text: string): string =>
  text
    .replaceAll(/\bsess_[0-9a-f]{32}/gu, "<session>")
    .replaceAll(/[^\s(]*\/bayma-execs\/[^\s(]*/gu, "<submission>")
    .replaceAll(/(?<=thread '<unnamed>' )\(\d+\)/gu, "(<id>)")
    .replaceAll(/\b\d{4}-\d\d-\d\dT[\d:.]+Z/gu, "<when>");

/** Holds `runtime` to the contract: what each thing asked of it came to, a line each. */
export const contract = Effect.fn("contract")(function* (
  runtime: string,
  more: More,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cells = CELLS[runtime];
  if (cells === undefined) {
    return yield* Effect.die(`no cells for ${runtime}`);
  }
  const place = yield* home;
  const lines: Array<string> = [];
  const note = (step: string, what: string) =>
    Effect.sync(() => {
      lines.push(
        `${step}: ${lasting(what.replaceAll(place.directory, "<home>"))}`,
      );
    });
  const ask = Effect.fnUntraced(function* (
    session: Session,
    step: string,
    code: string,
  ) {
    const came = yield* session.run(code);
    yield* note(
      step,
      told({
        ...came,
        ...(came.error !== undefined && { error: briefly(came.error) }),
        ...(came.error !== undefined &&
          came.stderr !== undefined && { stderr: briefly(came.stderr) }),
        ...(came.notice !== undefined && { notice: briefly(came.notice) }),
        ...(came.cut === true && { stdout: "…" }),
      }),
    );
    return came;
  });
  yield* Effect.forEach(
    Object.entries(more.project),
    Effect.fnUntraced(function* ([name, text]) {
      const file = path.join(place.directory, name);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, text);
    }),
  );
  const pixel = path.join(place.directory, "pixel.png");
  yield* fs.writeFile(pixel, Uint8Array.fromBase64(PIXEL));

  const { id, left } = yield* Effect.scoped(
    Effect.gen(function* () {
      const bayma = yield* place.serve();
      const session = yield* bayma.create(runtime);
      yield* Effect.forEach(more.uses, (code) =>
        ask(session, "a project's own", code),
      );
      yield* ask(session, "define", cells.define);
      yield* ask(session, "read", cells.read);
      yield* ask(session, "several lines", more.lines);
      yield* ask(session, "wait", more.waits);
      yield* ask(session, "show", more.shows);
      yield* ask(session, "stdout", cells.out);
      yield* ask(session, "stderr", cells.err);
      yield* ask(session, "a character in two writes", more.splits);
      yield* ask(session, "a flood", more.floods);
      const shown = yield* ask(
        session,
        "images",
        more.images(JSON.stringify(pixel)),
      );
      yield* Effect.forEach(shown.images ?? [], (uri) =>
        Effect.map(read(bayma, uri), (bytes) => {
          expect(bytes).toBe(PIXEL);
        }),
      );
      yield* ask(session, "fail", cells.failing);
      yield* ask(session, "no code of its language", cells.refused);
      yield* ask(session, "read, after failures", cells.read);
      yield* ask(session, "commit", cells.writeCheckpoint);
      yield* ask(session, "exit", more.exits);
      yield* ask(session, "after the exit", cells.readCheckpoint);
      yield* ask(session, "crash", more.crashes);
      yield* ask(session, "after the crash", cells.readCheckpoint);
      const spinning = yield* session.start(more.spins, 1000);
      yield* session.interrupt;
      const { error: _, ...interrupted } = yield* spinning.ends;
      yield* note("interrupted", told(interrupted));
      yield* ask(session, "after the interrupt", cells.readCheckpoint);
      yield* ask(session, "commit and fail", more.commitsAndFails);
      const endless = yield* session.start(more.spins, 1000);
      yield* bayma.killed;
      return { id: session.id, left: endless.id };
    }),
  );
  const committed = yield* Effect.flatMap(
    fs.readFileString(
      path.join(place.state, "checkpoints", id, "manifest.json"),
    ),
    Schema.decodeEffect(Committed),
  );
  yield* note(
    "its checkpoint",
    `${committed.codecId}, ${committed.payloadKind}`,
  );
  // Twice: what the first of them brings back, it must keep for the next.
  for (const step of ["a server later", "two servers later"]) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const bayma = yield* place.serve();
        if (step === "a server later") {
          const { exec } = yield* Effect.flatMap(
            read(bayma, `bayma:///session/${id}/exec/${left}`),
            Schema.decodeEffect(Execution),
          );
          yield* note(
            "what ran as its server was killed",
            `${exec.status}, ${exec.interruptionReason ?? "unsaid"}`,
          );
        }
        const session = yield* bayma.takeUp(id);
        // How it came back is the machine's: whole where CRIU can, and else from its checkpoint.
        const { notice: _, ...came } = yield* session.run(cells.readCheckpoint);
        yield* note(step, told(came));
      }),
    );
  }
  return `\n${lines.join("\n")}\n`;
});
