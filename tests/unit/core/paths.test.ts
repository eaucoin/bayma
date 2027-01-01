import { expect, live, promised } from "@bayma/testing";
import { cacheRoot, dataRoot, defaultStateDir, stateRoot } from "@bayma/engine";

const home = { HOME: "/home/someone" };

live(
  "state, cache, and data roots follow XDG with the conventional fallbacks",
  promised(() => {
    expect(stateRoot(home)).toBe("/home/someone/.local/state/bayma");
    expect(cacheRoot(home)).toBe("/home/someone/.cache/bayma");
    expect(dataRoot(home)).toBe("/home/someone/.local/share/bayma");
    expect(dataRoot({ ...home, XDG_DATA_HOME: "/xdg/data" })).toBe(
      "/xdg/data/bayma",
    );
    expect(stateRoot({ ...home, XDG_STATE_HOME: "/xdg/state" })).toBe(
      "/xdg/state/bayma",
    );
    expect(cacheRoot({ ...home, XDG_CACHE_HOME: "/xdg/cache" })).toBe(
      "/xdg/cache/bayma",
    );
    expect(cacheRoot({ ...home, BAYMA_CACHE_DIR: "/elsewhere" })).toBe(
      "/elsewhere",
    );
  }),
);

live(
  "the default state directory is keyed by the launch directory",
  promised(() => {
    const first = defaultStateDir("/projects/one", home);
    const again = defaultStateDir("/projects/one/", home);
    const other = defaultStateDir("/projects/two", home);
    expect(first).toBe(again);
    expect(first).not.toBe(other);
    expect(first.startsWith("/home/someone/.local/state/bayma/")).toBe(true);
    expect(first.slice(first.lastIndexOf("/") + 1)).toMatch(/^[0-9a-f]{16}$/);
    expect(
      defaultStateDir("/projects/one", { ...home, BAYMA_STATE_DIR: "/s" }),
    ).toBe("/s");
  }),
);
