// What a workflow asks before it writes into a folder that an agent named: is it the folder of a
// project Dum-E knows. Also says where the person's home is, which tests replace.
// oxlint-disable effecttsgo/node-builtin-import -- only to tell an absolute path.
import * as NodePath from "node:path";

import * as HostProcess from "@dume/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectService from "../project/ProjectService.ts";
import { checkOptions } from "./options.ts";

export const ProjectCheckResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), home: Schema.String }),
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
]);
export type ProjectCheckResult = typeof ProjectCheckResult.Type;

export class Projects extends Context.Service<
  Projects,
  { readonly check: (path: string) => Effect.Effect<ProjectCheckResult> }
>()("dume/workflows/projects") {}

const no = (reason: string) => ({ ok: false as const, reason });

/** For an engine built without projects, as in tests. */
export const unavailableProjects = Projects.of({
  check: Effect.fn("Projects.check")(() =>
    Effect.succeed(no("This server cannot look up projects.")),
  ),
});

export const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const home = yield* HostProcess.HomeDirectory;
  const fileSystem = yield* FileSystem.FileSystem;

  const check = Effect.fn("Projects.check")(function* (path: string) {
    if (!NodePath.isAbsolute(path)) return no("Give the project's absolute path.");
    // A project is kept under the name it was added by, which may go through a link.
    const names = [path];
    const real = yield* fileSystem.realPath(path).pipe(Effect.option);
    if (Option.isNone(real)) return no(`There is no folder at ${path}.`);
    if (real.value !== path) names.push(real.value);
    for (const name of names) {
      const found = yield* projects.getByWorkspaceRoot(name).pipe(Effect.option);
      if (Option.isNone(found)) return no("Dum-E could not read its projects.");
      if (Option.isSome(found.value)) return { ok: true as const, home };
    }
    return no(`${path} is not a project in Dum-E.`);
  });

  return Projects.of({ check });
});

/** Inside `step` only: the answer changes. */
export const projects = {
  Result: ProjectCheckResult,
  check: (options: { readonly path: string }) =>
    Effect.flatMap(Projects, (service) => {
      checkOptions("projects.check", options, ["path"]);
      return service.check(options.path);
    }),
};
