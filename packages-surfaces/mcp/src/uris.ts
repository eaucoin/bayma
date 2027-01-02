/** The addresses of what the server's clients read. */
export const SESSIONS_URI = "bayma:///sessions";
export const SERVER_EVENTS_URI = "bayma:///server/events";

export const sessionUri = (sessionId: string): string =>
  `bayma:///session/${sessionId}`;

export const execUri = (sessionId: string, execId: string): string =>
  `${sessionUri(sessionId)}/exec/${execId}`;

export const messagesUri = (sessionId: string, execId: string): string =>
  `${execUri(sessionId, execId)}/messages`;

export const imageUri = (
  sessionId: string,
  execId: string,
  seq: number,
): string => `${execUri(sessionId, execId)}/image/${seq}`;
