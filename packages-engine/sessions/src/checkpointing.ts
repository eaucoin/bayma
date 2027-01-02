/** What an exec's end makes of its session's checkpoint. */
import { type CheckpointCommit, type RuntimeId } from "@bayma/model";
import { Match, Option, Result } from "effect";

import { type Output } from "./output.ts";

/**
 * What to commit of `output`, as its exec ends, if anything: one that ends well commits once, or says
 * that it left what was committed as it was, where it was told of that (`reusable`), and one that
 * fails may say that it kept it. Anything else is the runtime's failure, for the reason given.
 */
export const committing = (
  { outcome, failed }: Output,
  runtimeId: RuntimeId,
  reusable: boolean,
): Result.Result<Option.Option<CheckpointCommit>, string> => {
  const failure = (did: string) => Result.fail(`runtime ${runtimeId} ${did}`);
  const nothing = Result.succeed(Option.none<CheckpointCommit>());
  const silent = failure(
    "completed a checkpointed exec without emitting a checkpoint outcome; exactly one valid commit or error preservation is required",
  );
  return Option.match(outcome, {
    onNone: () => silent,
    onSome: (settled) =>
      Match.value(settled).pipe(
        Match.when({ is: "committed" }, ({ commit }) =>
          commit.runtimeId === runtimeId
            ? Result.succeed(Option.some(commit))
            : failure(`emitted a ${commit.runtimeId} checkpoint`),
        ),
        Match.when({ is: "preserved" }, () =>
          failed
            ? nothing
            : failure("preserved a checkpoint after a successful exec"),
        ),
        Match.when({ is: "unchanged" }, () =>
          reusable
            ? nothing
            : failure(
                "said an exec left the session's checkpoint unchanged, where it was told of none to keep",
              ),
        ),
        Match.when({ is: "conflicting" }, () =>
          failure("emitted conflicting checkpoint outcomes for one exec"),
        ),
        Match.when({ is: "unreadable" }, () => silent),
        Match.exhaustive,
      ),
  });
};
