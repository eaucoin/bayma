/**
 * The connections a Python session holds across a restore, as one that talks to a server of its own
 * and to one elsewhere does: one over loopback, both of its ends in the session, and one to a server
 * outside the container, which the container reaches at its network's gateway. Asked afterwards, the
 * session says of each whether it still answers, was closed, or neither, and so hangs.
 */
import { Effect } from "effect";

import { dockerSays } from "./container.ts";

/** Says how the connection over loopback is, then the one outward: `('open', 'closed')`. */
export const PROBE =
  "(held_answers(held_loopback, held_accepted), held_answers(held_outward, held_outward))";

/** A server that echoes what it is sent, outside every container, and what opens the connections, and probes them. */
export const peer = Effect.gen(function* () {
  const host = yield* dockerSays(
    "network",
    "inspect",
    "--format={{(index .IPAM.Config 0).Gateway}}",
    "bridge",
  );
  const { port } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.listen({
        hostname: "0.0.0.0",
        port: 0,
        socket: {
          data: (socket, data) => {
            socket.write(data);
          },
        },
      }),
    ),
    (server) =>
      Effect.sync(() => {
        server.stop(true);
      }),
  );
  return `import socket
held_listener = socket.create_server(("127.0.0.1", 0))
held_loopback = socket.create_connection(held_listener.getsockname())
held_accepted, _ = held_listener.accept()
held_outward = socket.create_connection((${JSON.stringify(host)}, ${port}))
def held_answers(sender, receiver):
    sender.settimeout(10)
    receiver.settimeout(10)
    try:
        sender.sendall(b"ping")
        return "open" if receiver.recv(4) == b"ping" else "closed"
    except TimeoutError:
        return "hung"
    except OSError:
        return "closed"
${PROBE}`;
});
