/**
 * What everything a development command exports says of where it came from: the run itself, the
 * checkout, and the CI run where there is one. OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES say
 * otherwise of any of it.
 */
import { BAYMA_VERSION } from "@bayma/core/version";
import { type Attributes, type Environment } from "@bayma/telemetry";
import { Effect, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ATTRIBUTE, DEVELOPMENT } from "./names.ts";

/** A remote's URL, without whoever reads it in it. */
const withoutCredentials = (url: string): string => {
  const parsed = URL.parse(url);
  // What ssh takes, `git@host:owner/repository`, is no URL, and has no secret in it.
  if (parsed === null) {
    return url;
  }
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
};

/** What git says of this checkout, where it says anything. */
const git = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const cwd = yield* path.fromFileUrl(new URL("..", import.meta.url));
    const said = yield* spawner.string(
      ChildProcess.make("git", args, {
        cwd,
        stdin: "ignore",
        stderr: "ignore",
      }),
    );
    return said.trim();
  }).pipe(Effect.option);

const named = (
  name: string,
  value: string | undefined,
): Readonly<Record<string, string>> =>
  value === undefined || value === "" ? {} : { [name]: value };

const checkout = Effect.gen(function* () {
  const [revision, branch, remote] = yield* Effect.all(
    [
      git("rev-parse", "HEAD"),
      git("symbolic-ref", "--quiet", "--short", "HEAD"),
      git("remote", "get-url", "origin"),
    ],
    { concurrency: 3 },
  );
  return {
    ...named(ATTRIBUTE.vcsRefHeadRevision, Option.getOrUndefined(revision)),
    ...named(ATTRIBUTE.vcsRefHeadName, Option.getOrUndefined(branch)),
    ...named(
      ATTRIBUTE.vcsRepositoryUrlFull,
      Option.getOrUndefined(Option.map(remote, withoutCredentials)),
    ),
  };
});

/** What GitHub Actions says of the run, in the variables it gives every one. */
const githubRun = (env: Environment): Readonly<Record<string, string>> => {
  if (env["GITHUB_ACTIONS"] !== "true") {
    return {};
  }
  const {
    GITHUB_SERVER_URL: server = "",
    GITHUB_REPOSITORY: repository = "",
    GITHUB_RUN_ID: id = "",
    GITHUB_RUN_ATTEMPT: attempt = "",
  } = env;
  const url = [server, repository, id].includes("")
    ? ""
    : `${server}/${repository}/actions/runs/${id}${attempt === "" ? "" : `/attempts/${attempt}`}`;
  return {
    ...named(ATTRIBUTE.cicdPipelineName, env["GITHUB_WORKFLOW"]),
    ...named(ATTRIBUTE.cicdPipelineRunId, id),
    ...named(ATTRIBUTE.cicdPipelineTaskName, env["GITHUB_JOB"]),
    ...named(ATTRIBUTE.cicdPipelineRunUrlFull, url),
    // What a pull request checks out is a merge of its branch, which is the one named.
    ...named(
      ATTRIBUTE.vcsRefHeadName,
      env["GITHUB_HEAD_REF"] || env["GITHUB_REF_NAME"],
    ),
  };
};

/** What a development command run with `env` is, for all it exports. */
export const developmentResource = (env: Environment) =>
  Effect.map(checkout, (checkedOut): Attributes => ({
    "service.name": DEVELOPMENT,
    "service.version": BAYMA_VERSION,
    // A process is an instance of its own: what it counts starts from nothing, so runs that shared
    // one would read as one series that starts again and again.
    "service.instance.id": crypto.randomUUID(),
    ...checkedOut,
    ...githubRun(env),
  }));
