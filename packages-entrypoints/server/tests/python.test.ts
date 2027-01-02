/** What a Python session does of its own. */
import { PIXEL } from "@bayma/recording";
import { expect, slow } from "@bayma/testing";
import { home, read, TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { talk } from "./talk.ts";

const WHY = "its sessions are run";

/** What pytest's terminal reporter, and others, ask of a text stream before they write to it. */
const STREAMS = `import sys
def asked(stream):
    try:
        stream.write(b"not text")
    except TypeError:
        text = True
    return (stream.isatty(), stream.encoding, stream.errors, stream.writable(), stream.buffer.writable(), stream.write(""), text)
wrote = [sys.stdout.buffer.write(bytes([0xe2]))]
sys.stdout.flush()
wrote += [sys.stdout.write(""), sys.stdout.buffer.write(bytes([0x82, 0xac])), sys.stdout.write("out\\n")]
wrote += [sys.stderr.buffer.write(bytes([0xff])), sys.stderr.buffer.write(bytes([0xe2]))]
sys.stderr.flush()
wrote += [sys.stderr.buffer.write(bytes([0x82, 0xac])), sys.stderr.write("err\\n")]
asked(sys.stdout), asked(sys.stderr), wrote`;

slow(
  "its streams are text streams in UTF-8 that are no terminal, whose bytes may come apart",
  WHY,
  Effect.gen(function* () {
    expect(yield* talk("python", [STREAMS])).toMatchInlineSnapshot(`
      "
      ok; ((False, 'utf-8', 'replace', True, True, 0, True), (False, 'utf-8', 'replace', True, True, 0, True), [1, 0, 2, 4, 1, 1, 2, 4]); stdout "€out\\n"; stderr "�€err\\n"
      "
    `);
  }),
  TRIED,
);

slow(
  "an object that renders as an image is shown as one, as PIL's and matplotlib's do",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    const bayma = yield* place.serve();
    const session = yield* bayma.create("python");
    const shown = yield* session.run(`import base64
pixel = base64.b64decode("${PIXEL}")
class Rendered:
    def _repr_png_(self):
        return pixel
class Declined:
    def _repr_png_(self):
        return None
    def _repr_jpeg_(self):
        return pixel
class Figure:
    def savefig(self, file, format):
        file.write(pixel)
for image in (Rendered(), Declined(), Figure()):
    bayma_display_image(image)`);
    const images = yield* Effect.forEach(shown.images ?? [], (uri) =>
      read(bayma, uri),
    );
    expect(images).toEqual([PIXEL, PIXEL, PIXEL]);
    const { error = "" } = yield* session.run("bayma_display_image(42)");
    expect(error.trim().split("\n").at(-1)).toBe(
      "TypeError: bayma_display_image takes a path, bytes, or an object with _repr_png_, _repr_jpeg_, or savefig, not int",
    );
  }),
  TRIED,
);
