import { EnvironmentId, PlanId } from "@dume/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { PlanImplementContext } from "./PlanImplementContext";
import { ProposedPlanCard } from "./ProposedPlanCard";

const writeFile = vi.hoisted(() =>
  vi.fn<(request: unknown) => Promise<{ _tag: "Success"; value: { relativePath: string } }>>(),
);

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (() => true) as never,
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => writeFile) as never,
}));

it("collapses a long plan whose lines end in bare carriage returns", async () => {
  const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join("\r");

  await using screen = await render(
    <ProposedPlanCard
      planId={PlanId.make("plan-1")}
      planStatus="active"
      planMarkdown={plan}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(screen.getByText("Step 21")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand plan" }).click();
  await expect.element(screen.getByText("Step 21")).toBeVisible();
});

it("lays out a right-to-left plan title from the right so truncation keeps its opening words", async () => {
  await using screen = await render(
    <ProposedPlanCard
      planId={PlanId.make("plan-1")}
      planStatus="active"
      planMarkdown={"# خطة ترحيل قاعدة البيانات إلى الإصدار الجديد\n\n- الخطوة الأولى"}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("heading", { level: 3 })).toHaveAttribute("dir", "rtl");
});

it("offers Implement on the newest plan only, and says why it waits", async () => {
  const implementInNewThread = vi.fn();
  const card = (planId: string) => (
    <ProposedPlanCard
      planId={PlanId.make(planId)}
      planStatus="active"
      planMarkdown={`# ${planId}`}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />
  );
  const context = (blockedReason: string | null) => ({
    latestPlanId: PlanId.make("newer"),
    actions: {
      modelName: "Test model",
      blockedReason,
      busy: false,
      implement: vi.fn(),
      implementInNewThread,
    },
  });

  const view = (blockedReason: string | null) => (
    <PlanImplementContext value={context(blockedReason)}>
      {card("older")}
      {card("newer")}
    </PlanImplementContext>
  );
  await using screen = await render(view(null));

  await expect.element(screen.getByText("Replaced")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Implement with Test model" }))
    .toBeEnabled();
  await screen.getByRole("button", { name: "More ways to implement" }).click();
  await screen.getByRole("menuitem", { name: "In a new thread" }).click();
  expect(implementInNewThread).toHaveBeenCalledOnce();

  await screen.rerender(view("Wait for the thread to finish."));
  await expect
    .element(screen.getByRole("button", { name: "Implement with Test model" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Wait for the thread to finish.");
});
