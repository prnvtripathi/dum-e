// Whether a review may be gone by.
// oxlint-disable effecttsgo/global-date, effecttsgo/effect-fn-opportunity
import { commitOf, git, worktreeOf } from "./git.ts";
import { agentCheck, keyIn, promised } from "./guards.ts";
import { cut, describeFindings, trimFindings } from "./prompts.ts";
import { branchOf, type NightOf, Review, Reviewed } from "./types.ts";

/** What the builder's worktree holds uncommitted, which a review must leave as it was. */
export const uncommitted = (project: string, branch: string) =>
  promised(async () => {
    const worktree = await worktreeOf(project, branch);
    return worktree === undefined ? "" : git(worktree, "status", "--porcelain");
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
    readonly cwd: string;
    readonly failed: string | undefined;
    readonly review: (typeof Review)["Type"] | undefined;
  },
) =>
  Effect.gen(function* () {
    const { project } = night;
    const { commit, review } = input;
    const branch = branchOf(night.date, input.number);
    const judged = (
      reason: string | undefined,
      findings: (typeof Reviewed)["Type"]["findings"],
    ) => ({ now: Date.now(), reason, findings });
    const none = (reason: string) => judged(reason, []);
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
    if (review === undefined) return none(`No review: ${cut(input.failed ?? "it gave none")}`);
    const allowed = yield* agentCheck(night, night.reviewer, input.cwd);
    if (!allowed.ok) return none(`No review to go by. ${allowed.reason}`);
    if (review.status === "blocked") {
      return none(`The reviewer could not review it: ${cut(review.note ?? "no note")}`);
    }
    const read = review.commit;
    if (read === undefined || (yield* promised(() => commitOf(project, read))) !== commit) {
      return none(`The review is of ${read ?? "no commit"}, not of ${commit}.`);
    }
    if (review.findings === undefined) return none("The review gave no list of findings.");
    const findings = trimFindings(review.findings);
    const held = yield* keyIn(input.key, describeFindings(findings));
    if (held !== undefined) return none(`The review was withheld. ${held}`);
    return judged(undefined, findings);
  });
