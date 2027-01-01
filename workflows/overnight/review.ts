// Whether a review may be gone by.
// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-date
// oxlint-disable effecttsgo/effect-fn-opportunity
import { commitOf, git, worktreeOf } from "./git.ts";
import { keyIn, promised } from "./guards.ts";
import { cut, describeFindings, trimFindings } from "./prompts.ts";
import { branchOf, type NightOf, Review } from "./types.ts";

/** What the builder's worktree holds uncommitted, which a review must leave as it was. */
export const uncommitted = (project: string, branch: string) =>
  promised(async () => {
    const worktree = await worktreeOf(project, branch);
    return worktree === undefined ? "" : git(worktree, "status", "--porcelain");
  });

/** A review of `commit` to go by, or why there is none. Scans the findings for keys. */
export const readReview = (input: {
  readonly key: string;
  readonly commit: string;
  readonly project: string;
  readonly review: (typeof Review)["Type"] | undefined;
  readonly failed: string | undefined;
}) =>
  Effect.gen(function* () {
    const { commit, review } = input;
    const none = (reason: string) => ({ now: Date.now(), reason, findings: [] });
    if (review === undefined) return none(`No review: ${cut(input.failed ?? "it gave none")}`);
    if (review.status === "blocked") {
      return none(`The reviewer could not review it: ${cut(review.note ?? "no note")}`);
    }
    const read = review.commit;
    if (read === undefined || (yield* promised(() => commitOf(input.project, read))) !== commit) {
      return none(`The review is of ${read ?? "no commit"}, not of ${commit}.`);
    }
    if (review.findings === undefined) return none("The review gave no list of findings.");
    const findings = trimFindings(review.findings);
    const held = yield* keyIn(input.key, describeFindings(findings));
    if (held !== undefined) return none(`The review was withheld. ${held}`);
    return { now: Date.now(), findings };
  });

/**
 * Whether a finished turn of the reviewer is a review of `commit` to go by. It also puts the task
 * branch back if it moved: nothing the reviewer makes may end up on it.
 */
export const judgeReview = (
  night: NightOf,
  input: {
    readonly key: string;
    readonly number: number;
    readonly commit: string;
    readonly dirt: string;
    readonly failed: string | undefined;
    readonly review: (typeof Review)["Type"] | undefined;
  },
) =>
  Effect.gen(function* () {
    const { project } = night;
    const { commit } = input;
    const branch = branchOf(night.date, input.number);
    const none = (reason: string) => ({ now: Date.now(), reason, findings: [] });
    const tip = yield* promised(() => commitOf(project, `refs/heads/${branch}`));
    if (tip !== commit) {
      yield* promised(() =>
        git(project, "update-ref", `refs/heads/${branch}`, commit, ...(tip ? [tip] : [])),
      );
      return none(
        `${branch} moved during the review, to ${tip ?? "nothing"}. It was put back at ${commit}.`,
      );
    }
    if ((yield* uncommitted(project, branch)) !== input.dirt) {
      return none("Files in the builder's worktree changed during the review.");
    }
    return yield* readReview({ ...input, project });
  });
