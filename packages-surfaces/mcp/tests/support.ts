/** Sessions of a fake language, and a client of what the server offers of them. */
import { joined } from "@bayma/mcp/testing";
import { ACTOR, makeWorld, serve, type Server } from "@bayma/sessions/testing";
import { Effect } from "effect";

import { definitionOf, type Hosted } from "../src/index.ts";

export const BUN: Hosted = {
  runtimeId: "bun",
  heading: "Bun",
  description: "Runs JavaScript.",
};

/** What the server offers of `sessions`, in one language. */
export const offered = (sessions: Server) =>
  definitionOf({
    sessions,
    languages: [BUN],
    tokens: 10_000,
    durabilityMode: "ephemeral",
    actorOf: () => ACTOR,
  });

/** A client of a server of its own. */
export const served = Effect.gen(function* () {
  const world = yield* makeWorld();
  const sessions = yield* serve(world);
  const { client } = yield* joined(offered(sessions));
  return { world, sessions, client };
});
