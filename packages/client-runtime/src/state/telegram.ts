import { WS_METHODS } from "@dume/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createTelegramEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // The server needs settings:write for it, and the page asks only with it.
    state: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:telegram:state",
      tag: WS_METHODS.subscribeTelegram,
      idleTtlMs: 0,
    }),
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:connect",
      tag: WS_METHODS.telegramConnect,
    }),
    disconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:disconnect",
      tag: WS_METHODS.telegramDisconnect,
    }),
    pair: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:pair",
      tag: WS_METHODS.telegramPair,
    }),
    confirm: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:confirm",
      tag: WS_METHODS.telegramConfirm,
    }),
    cancelPairing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:cancel-pairing",
      tag: WS_METHODS.telegramCancelPairing,
    }),
    sendTest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:send-test",
      tag: WS_METHODS.telegramSendTest,
    }),
    settings: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:settings",
      tag: WS_METHODS.telegramSettings,
    }),
    reconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:telegram:reconnect",
      tag: WS_METHODS.telegramReconnect,
    }),
  };
}
