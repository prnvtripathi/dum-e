import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { CircleAlertIcon, ClipboardListIcon } from "lucide-react";

import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { ComposerContextLabel } from "../ComposerContextLabel";
import { MenuCheckboxItem } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import type { PlanFirstControl } from "./usePlanFirst";

/** "Plan first", or which agent cannot while the switch is on. */
function usePlanFirstLabel(control: PlanFirstControl) {
  const gt = useGT();
  return control.blockedName === null
    ? gt`Plan first`
    : gt`${{ name: control.blockedName }} cannot plan first`;
}

function usePlanFirstDescription(control: PlanFirstControl) {
  const gt = useGT();
  const held =
    control.blockedName !== null
      ? gt`Turn this off or pick another agent to send.`
      : control.support === "requested"
        ? gt`Asked to plan first. Nothing stops it from editing.`
        : gt`Plans first. It must ask you before it changes a file. Tools from MCP servers are not held back.`;
  return control.turnRunning
    ? `${held} ${gt`A message sent into the running turn joins it, so this applies from the next turn.`}`
    : held;
}

/** The switch inside the composer's overflow menu, on narrow screens. */
export function PlanFirstMenuItem({ control }: { control: PlanFirstControl }) {
  const label = usePlanFirstLabel(control);
  const description = usePlanFirstDescription(control);
  return (
    <MenuCheckboxItem
      variant="switch"
      checked={control.on}
      disabled={control.disabled}
      onCheckedChange={control.toggle}
      aria-description={description}
    >
      {label}
    </MenuCheckboxItem>
  );
}

/** The switch beside the permissions chip, in the composer footer or the new-thread strip. */
export function PlanFirstChip(props: {
  control: PlanFirstControl;
  size?: "sm" | "xs";
  /** Sits in the strip under a new thread, which collapses labels when it runs out of room. */
  inStrip?: boolean;
}) {
  const { control, inStrip } = props;
  const size = props.size ?? "sm";
  const label = usePlanFirstLabel(control);
  const description = usePlanFirstDescription(control);
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.planFirst",
  );
  const Icon = control.blockedName === null ? ClipboardListIcon : CircleAlertIcon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            size={size}
            aria-pressed={control.on}
            aria-label={label}
            aria-description={description}
            disabled={control.disabled}
            onClick={control.toggle}
            {...(inStrip ? { "data-composer-context-control": true } : {})}
          />
        }
      >
        {inStrip ? (
          <>
            <Icon aria-hidden="true" className="size-3" />
            <ComposerContextLabel>{label}</ComposerContextLabel>
          </>
        ) : (
          <>
            <ComposerControlIcon icon={Icon} size={size} />
            <span data-composer-control-label>{label}</span>
          </>
        )}
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-72">
        {control.blockedName === null && control.support === "requested" && !control.turnRunning ? (
          <T>
            Asked to plan first. <strong>Nothing stops it from editing.</strong>
          </T>
        ) : (
          description
        )}
        {shortcutLabel ? ` · ${shortcutLabel}` : null}
      </TooltipPopup>
    </Tooltip>
  );
}
