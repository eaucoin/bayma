/**
 * The package of Docker's Engine API: from Docker's own description of it, the operations bayma
 * calls and the fields it gives and reads.
 */
import {
  layerTransformerSchema,
  OpenApiGenerator,
} from "@effect/openapi-generator/OpenApiGenerator";
import { Effect, Schema } from "effect";
import { Yaml } from "effect/encoding";
import { type OpenAPISpec } from "effect/http-api/OpenApi";

import { type Generated } from "./generated.ts";
import { Description, narrow, type Used } from "./narrow.ts";

/** The API of Docker 25, the oldest Docker 29 still serves. */
const DOCKER: Used = {
  operations: [
    "SystemVersion",
    "ImageInspect",
    "ImageList",
    "ImageCreate",
    "ImageDelete",
    "ContainerList",
    "ContainerCreate",
    "ContainerWait",
    "ContainerStart",
    "ContainerKill",
    "ContainerDelete",
  ],
  fields: {
    ContainerConfig: {
      AttachStderr: "present",
      AttachStdin: "present",
      AttachStdout: "present",
      Cmd: "present",
      Env: "present",
      Image: "present",
      OpenStdin: "present",
      StdinOnce: "present",
      Tty: "present",
      User: "present",
      WorkingDir: "present",
    },
    ContainerCreate: { HostConfig: "present" },
    ContainerCreateResponse: { Id: "present" },
    ContainerSummary: { State: "present" },
    ContainerWaitExitError: { Message: "optional" },
    ContainerWaitResponse: { Error: "optional", StatusCode: "present" },
    ErrorResponse: { message: "present" },
    HostConfig: {
      AutoRemove: "present",
      Binds: "present",
      CapAdd: "present",
      NetworkMode: "present",
      SecurityOpt: "present",
    },
    ImageDeleteResponseItem: {},
    ImageInspect: { Id: "present" },
    ImageSummary: { RepoDigests: "nullable" },
    Resources: {},
    SystemVersion: { Version: "present" },
  },
};

const Read = Schema.fromJsonString(Description);

export const dockerPackage: Generated = {
  directory: "packages-generated/docker",
  source: {
    url: "https://raw.githubusercontent.com/moby/moby/v25.0.0/api/swagger.yaml",
    sha256: "8e33e8c83f4963535e624de923776e41aa5c3b827c2afb6c1b9ece4e461d9345",
  },
  describe: Effect.fnUntraced(function* (source) {
    const read = yield* Effect.fromResult(Yaml.parse(source));
    const description = yield* Schema.decodeUnknownEffect(Description)(read);
    return yield* Effect.fromResult(narrow(description, DOCKER));
  }),
  write: Effect.fnUntraced(function* (described) {
    const description = yield* Schema.decodeUnknownEffect(Read)(described);
    const generator = yield* OpenApiGenerator;
    const source = yield* generator.generate(
      // eslint-disable-next-line bayma/no-chained-assertion, typescript/no-unsafe-type-assertion -- the generator takes Swagger 2.0 too, which its type does not say
      description as unknown as OpenAPISpec,
      { name: "DockerApi", format: "httpclient" },
    );
    return `/**
 * Docker's Engine API, of version 1.44: what bayma uses of it, as Docker describes it. Written by
 * bun run generate from description.json, and not by hand.
 */
${source}`;
  }, Effect.provide(layerTransformerSchema)),
};
