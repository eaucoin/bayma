/** What the server offers, of the sessions it runs. */
import { type McpDefinition } from "@bayma/mcp";
import { BAYMA_VERSION } from "@bayma/core/version";
import { type RuntimeId } from "@bayma/model";

import { instructions, type Told } from "./instructions.ts";
import { resources } from "./resources.ts";
import { type Offering, tools } from "./tools.ts";

export { MOST_TOKENS } from "./tools.ts";

/** A language the server runs sessions in. */
export interface Hosted extends Told {
  readonly runtimeId: RuntimeId;
}

export interface Served extends Omit<Offering, "runtimeIds"> {
  /** In the product's order. */
  readonly languages: readonly [Hosted, ...ReadonlyArray<Hosted>];
}

export const definitionOf = ({
  languages,
  ...served
}: Served): McpDefinition => {
  const [first, ...rest] = languages;
  return {
    name: "bayma",
    version: BAYMA_VERSION,
    instructions: instructions(languages, served.tokens),
    tools: tools({
      ...served,
      runtimeIds: [first.runtimeId, ...rest.map(({ runtimeId }) => runtimeId)],
    }),
    resources: resources(served.sessions),
  };
};
