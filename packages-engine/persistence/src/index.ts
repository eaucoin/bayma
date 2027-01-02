/**
 * What a server keeps in its state directory, which it alone writes while it runs: each session's
 * catalog entry, history and checkpoint, and the count of their changes by which a save of the
 * sandbox knows whether it may still be restored.
 */
import { Layer } from "effect";

import { layer as catalogLayer } from "./catalog.ts";
import { layer as checkpointsLayer } from "./checkpoints.ts";
import { layer as directoryLayer } from "./directory.ts";
import { layer as diskLayer } from "./disk.ts";
import { layer as generationLayer } from "./generation.ts";
import { layer as historiesLayer } from "./histories.ts";

export {
  Catalog,
  type CatalogEntry,
  CatalogFile,
  type Listing,
  type UnreadableEntry,
} from "./catalog.ts";
export {
  CheckpointNotCommitted,
  Checkpoints,
  CheckpointUnreadable,
  type Committed,
  ManifestFile,
} from "./checkpoints.ts";
export {
  StateDirectory,
  StateDirectoryInUse,
  StateDirectoryNotLocked,
} from "./directory.ts";
export { Disk, DiskFailed } from "./disk.ts";
export {
  Generation,
  GENERATION_FILE,
  GenerationNotMoved,
  GenerationUnreadable,
  LAST_SAVE_FILE,
} from "./generation.ts";
export { Histories, HistoryFile } from "./histories.ts";
export { FileLocked, FileNotLocked, lockFile } from "./lock.ts";
export { removeTree } from "./tree.ts";

/** What is kept in the state directory there is, on the disk there is. */
export const stores = Layer.mergeAll(
  catalogLayer,
  checkpointsLayer,
  historiesLayer,
  generationLayer,
);

/** What a server keeps in the directory at `requested`, for as long as its scope lasts. */
export const layer = (requested: string) =>
  stores.pipe(
    Layer.provideMerge(directoryLayer(requested)),
    Layer.provideMerge(diskLayer),
  );
