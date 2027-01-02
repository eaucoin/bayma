/** What was told of late, numbered, for a client that asks for it: as much as the bounds keep. */
import { type LoggedEvent, type SessionEvent } from "@bayma/model";

const MOST_EVENTS = 512;
const MOST_BYTES = 4 * 1024 * 1024;

const bytesOf = (logged: LoggedEvent): number =>
  new TextEncoder().encode(JSON.stringify(logged)).length;

export interface EventLog {
  readonly add: (event: SessionEvent, occurredAtMs: number) => void;
  /** Those kept from the one numbered `seq` on. */
  readonly since: (seq: number) => ReadonlyArray<LoggedEvent>;
}

export const makeEventLog = (): EventLog => {
  const kept: Array<{ readonly logged: LoggedEvent; readonly bytes: number }> =
    [];
  let bytes = 0;
  let last = 0;
  return {
    add: (event, occurredAtMs) => {
      last += 1;
      const logged = { seq: last, occurredAtMs, event };
      const size = bytesOf(logged);
      kept.push({ logged, bytes: size });
      bytes += size;
      while (kept.length > MOST_EVENTS || bytes > MOST_BYTES) {
        bytes -= kept.shift()?.bytes ?? 0;
      }
    },
    since: (seq) =>
      kept.flatMap(({ logged }) => (logged.seq >= seq ? [logged] : [])),
  };
};
