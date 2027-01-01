/** How a pull goes, from what Docker reports of each of the image's layers. */
import { type PullEvent } from "@bayma/docker";
import { Stream } from "effect";

interface Layer {
  /** How much of it has come, and is to, in bytes. */
  readonly current: number;
  readonly total: number;
  readonly pulled: boolean;
}
type Layers = ReadonlyMap<string, Layer>;

const MB = 1_000_000;

/** `layer` once `event` has come of it. */
const after = (layer: Layer, { status, progressDetail }: PullEvent): Layer => {
  const total = progressDetail?.total ?? 0;
  switch (status) {
    case "Downloading":
      return total === 0
        ? layer
        : { ...layer, current: progressDetail?.current ?? 0, total };
    case "Download complete":
      return { ...layer, current: layer.total };
    case "Pull complete":
    case "Already exists":
      return { ...layer, pulled: true };
    case undefined:
    default:
      return layer;
  }
};

const readsAs = (layers: Layers): string => {
  const all = [...layers.values()];
  const sum = (of: (layer: Layer) => number): number =>
    all.reduce((total, layer) => total + of(layer), 0);
  return `pulled ${sum(({ pulled }) => Number(pulled))} of ${all.length} layers, ${Math.round(sum(({ current }) => current) / MB)} of ${Math.round(sum(({ total }) => total) / MB)} MB downloaded`;
};

/**
 * What to say as `events` come: on a `terminal`, one line, written again each time; elsewhere, a
 * line as each layer is pulled.
 */
export const pullingSaid =
  (terminal: boolean) =>
  <E, R>(events: Stream.Stream<PullEvent, E, R>): Stream.Stream<string, E, R> =>
    Stream.mapAccum(
      events,
      (): Layers => new Map(),
      (layers, event): readonly [Layers, ReadonlyArray<string>] => {
        if (event.id === undefined || event.status === undefined) {
          return [layers, []];
        }
        const layer = layers.get(event.id) ?? {
          current: 0,
          total: 0,
          pulled: false,
        };
        const now = after(layer, event);
        const all = new Map(layers).set(event.id, now);
        if (terminal) {
          return [all, [`\r\u001B[K${readsAs(all)}`]];
        }
        return [all, now.pulled && !layer.pulled ? [`${readsAs(all)}\n`] : []];
      },
      { onHalt: (layers) => (terminal && layers.size > 0 ? ["\n"] : []) },
    );
