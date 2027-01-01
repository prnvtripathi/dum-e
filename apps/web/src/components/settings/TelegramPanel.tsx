import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@dume/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@dume/contracts/auth";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import type {
  TelegramAlertLevel,
  TelegramPairResult,
  TelegramSettings,
  TelegramSettingsInput,
  TelegramState,
} from "@dume/contracts/telegram";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { telegramEnvironment } from "../../state/telegram";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function TelegramPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const allowed = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const machine = environment?.label;
  const message =
    environmentId === null || !config
      ? gt`Waiting for the server.`
      : config.environment.capabilities.telegram !== true
        ? machine
          ? gt`Update ${machine} to use Telegram.`
          : gt`Update the server to use Telegram.`
        : !allowed
          ? gt`Setting up Telegram needs permission to change settings.`
          : null;
  return (
    <SettingsPageContainer>
      {message !== null || environmentId === null ? (
        <p className="text-sm text-muted-foreground">{message}</p>
      ) : (
        <Telegram
          key={environmentId}
          environmentId={environmentId}
          canTest={config?.environment.capabilities.telegramTest === true}
        />
      )}
    </SettingsPageContainer>
  );
}

function Telegram({ environmentId, canTest }: { environmentId: EnvironmentId; canTest: boolean }) {
  const gt = useGT();
  const query = useEnvironmentQuery(telegramEnvironment.state({ environmentId, input: {} }));
  const connect = useAtomCommand(telegramEnvironment.connect);
  const disconnect = useAtomCommand(telegramEnvironment.disconnect);
  const pair = useAtomCommand(telegramEnvironment.pair);
  const confirm = useAtomCommand(telegramEnvironment.confirm);
  const cancelPairing = useAtomCommand(telegramEnvironment.cancelPairing);
  const reconnect = useAtomCommand(telegramEnvironment.reconnect);
  const updateSettings = useAtomCommand(telegramEnvironment.settings);
  const sendTest = useAtomCommand(telegramEnvironment.sendTest);
  const [tested, setTested] = useState(false);
  const [token, setToken] = useState("");
  const [link, setLink] = useState<TelegramPairResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async <A, E>(
    command: () => Promise<AtomCommandResult<A, E>>,
    done?: (value: A) => void,
  ) => {
    setBusy(true);
    setError(null);
    setTested(false);
    const result = await command();
    setBusy(false);
    if (result._tag === "Success") return done?.(result.value);
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`That did not work.`);
  };
  const target = { environmentId, input: {} };
  const state = query.data;
  const askDisconnect = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Disconnect Telegram? This also clears your alert settings and allowed projects.`,
      { variant: "destructive" },
    );
    if (confirmed) await run(() => disconnect(target));
  };

  return (
    <>
      <SettingsSection
        id="telegram"
        title={gt`Telegram`}
        description={gt`Use your own bot from your phone: /status, /stop, alerts, answers, new tasks and follow-ups. Telegram can read bot chats. Nothing names a project you have not allowed. Only common key shapes are removed from text before it leaves, so a plain password or a line of code can get through.`}
      >
        {state === null ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            {query.error ?? gt`Waiting for the server.`}
          </p>
        ) : state.connection === null ? (
          <SettingsRow
            title={gt`Bot token`}
            description={gt`Create a bot with @BotFather in Telegram, then paste its token. It is saved on this machine and never shown again.`}
          >
            <form
              className="flex flex-col gap-2 pt-2 pb-3 sm:flex-row"
              onSubmit={(event) => {
                event.preventDefault();
                void run(
                  () => connect({ environmentId, input: { token } }),
                  () => setToken(""),
                );
              }}
            >
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                aria-label={gt`Bot token`}
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
              <Button type="submit" size="sm" disabled={busy || token.trim() === ""}>
                {busy ? gt`Connecting…` : gt`Connect`}
              </Button>
            </form>
          </SettingsRow>
        ) : (
          <Connected
            connection={state.connection}
            pairing={state.pairing}
            link={link !== null && link.expiresAt === state.pairing?.expiresAt ? link.link : null}
            busy={busy}
            tested={tested}
            onTest={
              canTest
                ? () =>
                    void run(
                      () => sendTest(target),
                      () => setTested(true),
                    )
                : null
            }
            onPair={() => void run(() => pair(target), setLink)}
            onConfirm={(userId) => void run(() => confirm({ environmentId, input: { userId } }))}
            onCancelPairing={() => void run(() => cancelPairing(target))}
            onReconnect={() => void run(() => reconnect(target))}
            onDisconnect={() => void askDisconnect()}
          />
        )}
        {error === null ? null : (
          <p role="alert" className="px-4 py-3 text-sm text-destructive">
            {error}
          </p>
        )}
      </SettingsSection>
      {state?.connection == null || state.settings === undefined ? null : (
        <Alerts
          environmentId={environmentId}
          settings={state.settings}
          busy={busy}
          onChange={(input) => void run(() => updateSettings({ environmentId, input }))}
        />
      )}
    </>
  );
}

function Alerts(props: {
  environmentId: EnvironmentId;
  settings: TelegramSettings;
  busy: boolean;
  onChange: (input: TelegramSettingsInput) => void;
}) {
  const gt = useGT();
  const { settings, busy, onChange } = props;
  const quiet = settings.quietHours;
  const projects = useProjects().filter((project) => project.environmentId === props.environmentId);
  const levels: Record<TelegramAlertLevel, string> = {
    stuck: gt`Only when stuck`,
    balanced: gt`Balanced`,
    everything: gt`Everything`,
  };
  return (
    <SettingsSection id="telegram-alerts" title={gt`Alerts`}>
      <SettingsRow
        title={gt`Projects allowed`}
        description={gt`Alerts, answers, new tasks and names in /status are for these projects only. Alerts pause while you are using Dum-E.`}
      >
        <div className="flex flex-col gap-2 pt-2 pb-3">
          {projects.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No projects on this server.</T>
            </p>
          ) : (
            projects.map((project) => (
              <label key={project.id} className="flex min-w-0 items-center gap-2 text-sm">
                <Checkbox
                  disabled={busy}
                  checked={settings.allowedProjectIds.includes(project.id)}
                  onCheckedChange={(checked) =>
                    onChange({
                      allowedProjectIds: checked
                        ? [...settings.allowedProjectIds, project.id]
                        : settings.allowedProjectIds.filter((id) => id !== project.id),
                    })
                  }
                />
                <span className="truncate">{project.title}</span>
              </label>
            ))
          )}
        </div>
      </SettingsRow>
      <SettingsRow
        title={gt`Allow requests from Telegram`}
        description={gt`Off, no task can be started or followed up, a workflow's question is answered in the app, and a permission request offers only Deny. Anyone holding your unlocked phone can press these buttons.`}
        control={
          <Switch
            aria-label={gt`Allow requests from Telegram`}
            disabled={busy}
            checked={settings.allowCommands}
            onCheckedChange={(allowCommands) => onChange({ allowCommands })}
          />
        }
      />
      {settings.screenshots === undefined ? null : (
        <SettingsRow
          title={gt`Offer a night's screenshots`}
          description={gt`Screenshots can show private data. Dum-E cannot check them for keys. The morning report gets a button, and nothing is sent until you tap it.`}
          control={
            <Switch
              aria-label={gt`Offer a night's screenshots`}
              disabled={busy}
              checked={settings.screenshots}
              onCheckedChange={(screenshots) => onChange({ screenshots })}
            />
          }
        />
      )}
      <SettingsRow
        title={gt`Alert level`}
        description={gt`Questions and a night that stops early are always told. Balanced adds a silent morning report. Everything also tells when a turn ends and when quota runs low. Balanced and Everything tell when a task you started from Telegram finishes.`}
        control={
          <Select
            value={settings.alertLevel}
            onValueChange={(alertLevel) =>
              onChange({ alertLevel: alertLevel as TelegramAlertLevel })
            }
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-44"
              aria-label={gt`Alert level`}
              disabled={busy}
            >
              <SelectValue>{levels[settings.alertLevel]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {(["stuck", "balanced", "everything"] as const).map((level) => (
                <SelectItem hideIndicator key={level} value={level}>
                  {levels[level]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt`Quiet hours`}
        description={gt`Alerts wait until they end. Your commands and replies still work. Times are the server's own.`}
        control={
          <Switch
            aria-label={gt`Quiet hours`}
            disabled={busy}
            checked={quiet.enabled}
            onCheckedChange={(enabled) => onChange({ quietHours: { ...quiet, enabled } })}
          />
        }
      >
        {quiet.enabled ? (
          <div className="flex flex-wrap items-center gap-2 pb-3">
            {(["start", "end"] as const).map((edge) => (
              <DraftInput
                key={edge}
                type="time"
                className="w-32"
                // Not disabled, which would drop the focus of someone who tabbed here.
                readOnly={busy}
                aria-label={edge === "start" ? gt`Quiet from` : gt`Quiet until`}
                value={quiet[edge]}
                onCommit={(time) => {
                  // A half-typed time reads as empty.
                  if (time === "") return;
                  onChange({ quietHours: { ...quiet, [edge]: time } });
                }}
              />
            ))}
          </div>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}

function Connected(props: {
  connection: NonNullable<TelegramState["connection"]>;
  pairing: TelegramState["pairing"];
  link: string | null;
  busy: boolean;
  /** The last test message arrived at Telegram. */
  tested: boolean;
  /** Null on a server that cannot send one. */
  onTest: (() => void) | null;
  onPair: () => void;
  onConfirm: (userId: number) => void;
  onCancelPairing: () => void;
  onReconnect: () => void;
  onDisconnect: () => void;
}) {
  const gt = useGT();
  const { connection, pairing, link, busy } = props;
  const candidate = pairing?.candidate ?? null;
  return (
    <>
      <SettingsRow
        title={gt`Bot`}
        description={<span className="break-all">@{connection.botUsername}</span>}
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={busy}
            onClick={props.onDisconnect}
          >
            <T>Disconnect</T>
          </Button>
        }
      />
      {connection.paused === null ? null : (
        <SettingsRow
          title={gt`Not listening`}
          description={
            connection.paused === "conflict"
              ? gt`Another program uses this bot. Stop it, then press Reconnect.`
              : gt`Telegram refused the token. If you replaced it in BotFather, disconnect and connect again.`
          }
          control={
            <Button size="sm" variant="outline" disabled={busy} onClick={props.onReconnect}>
              <T>Reconnect</T>
            </Button>
          }
        />
      )}
      {connection.account !== null ? (
        <SettingsRow
          title={gt`Paired account`}
          description={
            <span className="break-words">
              {connection.account.name} ({connection.account.userId})
              {props.tested ? (
                <span role="status" className="block">
                  <T>Sent. Look at your phone.</T>
                </span>
              ) : null}
            </span>
          }
          control={
            props.onTest === null ? undefined : (
              <Button size="sm" variant="outline" disabled={busy} onClick={props.onTest}>
                <T>Send a test message</T>
              </Button>
            )
          }
        />
      ) : candidate !== null ? (
        <SettingsRow
          title={gt`Is this you?`}
          description={
            <span className="break-words">
              <T>
                <Var>{candidate.name}</Var> (account <Var>{String(candidate.userId)}</Var>) asks to
                control this machine. Confirm only your own account.
              </T>
            </span>
          }
          control={
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={props.onCancelPairing}>
                <T>Not me</T>
              </Button>
              <Button size="sm" disabled={busy} onClick={() => props.onConfirm(candidate.userId)}>
                <T>Confirm</T>
              </Button>
            </div>
          }
        />
      ) : (
        <SettingsRow
          title={gt`Pair your account`}
          description={
            pairing === null
              ? gt`Only the account you confirm here can send commands.`
              : gt`Open the link on your phone within 5 minutes and press Start. It works once.`
          }
          control={
            pairing === null ? (
              <Button
                size="sm"
                disabled={busy || connection.paused !== null}
                onClick={props.onPair}
              >
                <T>Pair</T>
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={busy} onClick={props.onCancelPairing}>
                <T>Cancel</T>
              </Button>
            )
          }
        >
          {link === null ? null : (
            <div className="flex flex-col items-start gap-3 pb-3">
              <div className="rounded-xl bg-white p-3">
                <QRCodeSvg
                  value={link}
                  size={168}
                  level="M"
                  marginSize={1}
                  title={gt`Pairing link. Scan with your phone`}
                />
              </div>
              <a
                data-broadcast-private
                className="break-all text-xs underline"
                href={link}
                target="_blank"
                rel="noreferrer"
              >
                {link}
              </a>
            </div>
          )}
        </SettingsRow>
      )}
    </>
  );
}
