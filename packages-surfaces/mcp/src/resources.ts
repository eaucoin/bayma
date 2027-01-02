/** What clients read of the sessions: who they are, what they ran, and what came of it. */
import {
  type Contents,
  type FixedResource,
  type ResourceTemplate,
} from "@bayma/mcp";
import {
  type Exec,
  type ExecMessage,
  type LoggedEvent,
  type SessionDetail,
  type SessionSummary,
} from "@bayma/model";
import { type Sessions } from "@bayma/sessions";
import { Effect } from "effect";

import { SERVER_EVENTS_URI, SESSIONS_URI, sessionUri } from "./uris.ts";

const MIME_TYPE = "application/json";

type Read =
  | { readonly sessions: ReadonlyArray<SessionSummary> }
  | { readonly events: ReadonlyArray<LoggedEvent> }
  | { readonly session: SessionDetail }
  | { readonly sessionId: string; readonly exec: Exec }
  | {
      readonly sessionId: string;
      readonly execId: string;
      readonly messages: ReadonlyArray<ExecMessage>;
    };

const json = (value: Read): Contents => ({
  mimeType: MIME_TYPE,
  text: `${JSON.stringify(value, undefined, 2)}\n`,
});

/**
 * An exec's resources are its template's alone, never listed: every exec of every session listed came
 * to more than a client takes in one message (16.9 MB from about 200 sessions). A client knows its
 * execs' IDs from exec and wait, and a session's latest from its resource.
 */
export const resources = ({
  list,
  detail,
  exec,
  image,
  events,
}: Sessions["Service"]): ReadonlyArray<FixedResource | ResourceTemplate> => [
  {
    name: "sessions",
    uri: SESSIONS_URI,
    title: "Sessions",
    description: "Known Bayma sessions, including non-live recoverable state.",
    mimeType: MIME_TYPE,
    read: Effect.map(list, (sessions) => json({ sessions })),
  },
  {
    name: "server-events",
    uri: SERVER_EVENTS_URI,
    title: "Server Events",
    description: "Recent server-level lifecycle events.",
    mimeType: MIME_TYPE,
    read: Effect.map(events(1), (said) => json({ events: said })),
  },
  {
    name: "session",
    uriTemplate: "bayma:///session/{sessionId}",
    title: "Session",
    description:
      "Status and metadata for a single session, including ownership and execution history.",
    mimeType: MIME_TYPE,
    list: Effect.map(list, (sessions) =>
      sessions.map(({ sessionId, title }) => ({
        uri: sessionUri(sessionId),
        name: title,
      })),
    ),
    read: (variable) =>
      Effect.map(detail(variable("sessionId")), (session) => json({ session })),
  },
  {
    name: "session-exec",
    uriTemplate: "bayma:///session/{sessionId}/exec/{execId}",
    title: "Execution",
    description: "Status, timing, code, and message summary for a single exec.",
    mimeType: MIME_TYPE,
    read: (variable) => {
      const sessionId = variable("sessionId");
      return Effect.map(exec(sessionId, variable("execId")), (ran) =>
        json({ sessionId, exec: ran }),
      );
    },
  },
  {
    name: "session-exec-messages",
    uriTemplate: "bayma:///session/{sessionId}/exec/{execId}/messages",
    title: "Execution Messages",
    description:
      "Ordered stdout, stderr, result, error, and image messages for a single exec.",
    mimeType: MIME_TYPE,
    read: (variable) => {
      const sessionId = variable("sessionId");
      const execId = variable("execId");
      return Effect.map(exec(sessionId, execId), ({ messages }) =>
        json({ sessionId, execId, messages }),
      );
    },
  },
  {
    name: "session-exec-image",
    uriTemplate: "bayma:///session/{sessionId}/exec/{execId}/image/{seq}",
    title: "Execution Image",
    description:
      "An image an exec showed, as the image message at seq of its messages.",
    read: (variable) =>
      Effect.map(
        image(
          variable("sessionId"),
          variable("execId"),
          Number(variable("seq")),
        ),
        ({ mimeType, bytes }) => ({ mimeType, bytes }),
      ),
  },
];
