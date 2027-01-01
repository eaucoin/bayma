/** What is set up of bayma here, and what of it would not work. */
import { Docker } from "@bayma/docker";
import { Effect, FileSystem, Option, Result } from "effect";

import {
  type McpClient,
  MCP_CLIENTS,
  registrationOf,
  registrationProblem,
} from "./clients.ts";
import { connect } from "./connect.ts";
import { type Image, image, MissingImage } from "./image.ts";
import { type Places, places } from "./paths.ts";
import { VERSION } from "./release.ts";
import { say } from "./say.ts";
import { installedVersions } from "./setup.ts";

/** Docker as it answered: its version, where it does, and whether it has `wanted`. */
const askDocker = Effect.fn("askDocker")(function* (
  wanted: Option.Option<Image>,
) {
  const docker = yield* Docker;
  const { Version } = yield* docker.version;
  return {
    said: `${Version} at ${docker.socketPath}`,
    present: Option.isSome(wanted)
      ? Option.isSome(yield* docker.inspectImage(wanted.value.reference))
      : false,
  };
});

/** The toolbelt the image installed, by the version of bayma it is of. */
const toolbelt = Effect.fnUntraced(function* (at: Places) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.exists(at.toolbeltVersion))
    ? `${(yield* fs.readFileString(at.toolbeltVersion)).trim()} at ${at.toolbelt}`
    : `not installed at ${at.toolbelt}`;
});

/** What is registered with `client`. */
const registration = Effect.fnUntraced(function* (client: McpClient) {
  const launched = yield* registrationOf(client);
  if (Option.isNone(launched)) {
    return "bayma is not registered";
  }
  const { command, args } = launched.value;
  return Option.match(yield* registrationProblem(launched.value), {
    onNone: () => [command, ...args].join(" "),
    onSome: (problem) =>
      `${[command, ...args].join(" ")}, which is broken: ${problem}; npx bayma-repl init registers bayma again`,
  });
});

/** Says all there is to say, whether Docker answers or not. */
export const showStatus = Effect.fn("showStatus")(function* () {
  const here = yield* places;
  const wanted = yield* Effect.result(image);
  const answered = yield* Effect.result(
    connect(askDocker(Result.getSuccess(wanted))),
  );
  const imageSaid = (of: Image): string => {
    if (Result.isFailure(answered)) {
      return `${of.reference}, not known to be here without Docker`;
    }
    return answered.success.present
      ? of.reference
      : new MissingImage(of).message;
  };
  const versions = yield* installedVersions(here);
  const registrations = yield* Effect.forEach(MCP_CLIENTS, (client) =>
    Effect.map(registration(client), (said) => `${client.name}: ${said}`),
  );
  yield* say(
    [
      `bayma ${VERSION}`,
      `Docker: ${Result.match(answered, { onSuccess: ({ said }) => said, onFailure: ({ message }) => message })}`,
      `image: ${Result.match(wanted, { onSuccess: imageSaid, onFailure: ({ message }) => message })}`,
      `toolbelt: ${yield* toolbelt(here)}`,
      `installed for MCP clients: ${versions.length > 0 ? versions.join(", ") : "none"}`,
      ...registrations,
    ].join("\n"),
  );
});
