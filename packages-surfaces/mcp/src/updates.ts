/** Tells a client of changes to the resources it subscribed to, and to which there are. */
import { type McpClient } from "@bayma/mcp";
import { type SessionEvent } from "@bayma/model";
import { Effect, FiberHandle, type Scope } from "effect";

import {
  execUri,
  messagesUri,
  SERVER_EVENTS_URI,
  SESSIONS_URI,
  sessionUri,
} from "./uris.ts";

/** The resources list holds sessions, not execs, so an exec's start leaves it as it was. */
const changesList = ({ type }: SessionEvent): boolean =>
  type === "session/started" || type === "session/closed";

const changed = (event: SessionEvent): ReadonlyArray<string> => {
  if (event.type === "session/pressureWarning") {
    return [SERVER_EVENTS_URI, SESSIONS_URI];
  }
  const { sessionId } = event;
  const ofSession = [SERVER_EVENTS_URI, SESSIONS_URI, sessionUri(sessionId)];
  return "execId" in event && event.execId !== undefined
    ? [
        ...ofSession,
        execUri(sessionId, event.execId),
        messagesUri(sessionId, event.execId),
      ]
    : ofSession;
};

/** Tells `client` of what each event changed, for as long as its scope. */
export type Updates = (event: SessionEvent) => Effect.Effect<void>;

/**
 * One telling at a time: what changes while one is under way is told once in the next, however often
 * it did.
 */
export const makeUpdates = ({
  subscriptions,
  tellUpdated,
  tellListChanged,
}: Pick<
  McpClient,
  "subscriptions" | "tellListChanged" | "tellUpdated"
>): Effect.Effect<Updates, never, Scope.Scope> =>
  Effect.gen(function* () {
    const telling = yield* FiberHandle.make();
    const waiting = new Set<string>();
    let isListChanged = false;

    const tell: Effect.Effect<void> = Effect.suspend(() => {
      if (!isListChanged && waiting.size === 0) {
        return Effect.void;
      }
      const list = isListChanged ? Effect.ignore(tellListChanged) : Effect.void;
      const uris = [...waiting];
      isListChanged = false;
      waiting.clear();
      return list.pipe(
        Effect.andThen(
          Effect.forEach(uris, (uri) => Effect.ignore(tellUpdated(uri)), {
            concurrency: "unbounded",
            discard: true,
          }),
        ),
        Effect.andThen(tell),
      );
    });

    return (event) =>
      Effect.suspend(() => {
        isListChanged ||= changesList(event);
        for (const uri of changed(event)) {
          if (subscriptions.has(uri)) {
            waiting.add(uri);
          }
        }
        return isListChanged || waiting.size > 0
          ? Effect.asVoid(
              FiberHandle.run(telling, tell, { onlyIfMissing: true }),
            )
          : Effect.void;
      });
  });
