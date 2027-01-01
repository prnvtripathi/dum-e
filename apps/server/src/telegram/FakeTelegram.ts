// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- a plain Node server standing in for Telegram, also run by hand outside any Effect runtime
// A stand-in for Telegram on loopback, for tests and `scripts/fake-telegram.ts`. It speaks the
// few methods Dum-E calls, and can refuse, limit, hang, redirect and conflict.
import * as NodeHttp from "node:http";

type Json = Record<string, unknown>;

export interface FakeSent {
  readonly chatId: number;
  readonly text: string;
  readonly buttons: ReadonlyArray<{ readonly text: string; readonly data: string }>;
  readonly messageId: number;
  readonly silent: boolean;
}

export interface FakeEdit {
  readonly messageId: number;
  readonly text: string;
  readonly buttons: FakeSent["buttons"];
}

export interface FakePhoto {
  readonly chatId: number;
  readonly caption: string;
  /** The file's bytes, read as text. */
  readonly content: string;
}

/** What the next call to a method does instead of answering. */
export type FakeFault =
  | { readonly kind: "refuse"; readonly code: number; readonly retryAfter?: number }
  | { readonly kind: "garbage" }
  | { readonly kind: "drop" }
  | { readonly kind: "hang" }
  | { readonly kind: "redirect"; readonly to: string };

const buttonsOf = (body: Json): FakeSent["buttons"] => {
  const markup = body.reply_markup as
    | { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
    | undefined;
  return (markup?.inline_keyboard.flat() ?? []).map((button) => ({
    text: button.text,
    data: button.callback_data,
  }));
};

export interface FakeTelegram {
  readonly url: string;
  readonly sent: ReadonlyArray<FakeSent>;
  readonly photos: ReadonlyArray<FakePhoto>;
  readonly answers: ReadonlyArray<string>;
  readonly requests: ReadonlyArray<{ readonly method: string; readonly body: Json }>;
  webhookUrl: string;
  /** Applies to every later call of `method` until cleared. `*` is every method. */
  fault: (method: string, fault: FakeFault | undefined, times?: number) => void;
  /** Queues an update and returns its id. */
  push: (update: Json) => number;
  message: (from: number, text: string, extra?: Json) => number;
  tap: (from: number, data: string, extra?: Json) => number;
  /** A message sent as a reply to `messageId`. */
  reply: (from: number, messageId: number, text: string, extra?: Json) => number;
  readonly edits: ReadonlyArray<FakeEdit>;
  /** The `count`th message sent, once it arrives. */
  nextSent: (count: number) => Promise<FakeSent>;
  /** Resolves once the client asked for updates past `updateId`, so it was dealt with. */
  dealtWith: (updateId: number) => Promise<void>;
  /** Resolves on the next request for `method`. */
  requested: (method: string) => Promise<void>;
  close: () => Promise<void>;
}

export const startFakeTelegram = async (
  options: { readonly port?: number } = {},
): Promise<FakeTelegram> => {
  const sent: Array<FakeSent> = [];
  const answers: Array<string> = [];
  const edits: Array<FakeEdit> = [];
  const photos: Array<FakePhoto> = [];
  const requests: Array<{ method: string; body: Json }> = [];
  const updates: Array<Json & { update_id: number }> = [];
  const faults = new Map<string, { fault: FakeFault; times: number }>();
  const waiters: Array<() => boolean> = [];
  const pollers = new Set<() => void>();
  let updateId = 0;
  let confirmed = 0;

  const wake = () => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (waiters[index]!()) waiters.splice(index, 1);
    }
  };
  const until = (ready: () => boolean) =>
    new Promise<void>((resolve) => {
      if (ready()) return resolve();
      waiters.push(() => {
        if (!ready()) return false;
        resolve();
        return true;
      });
    });

  const push = (update: Json) => {
    updateId += 1;
    updates.push({ ...update, update_id: updateId });
    for (const poll of pollers) poll();
    return updateId;
  };
  const person = (id: number) => ({ id, is_bot: false, first_name: `User ${id}` });
  const message = (from: number, text: string, extra: Json = {}) =>
    push({
      message: {
        message_id: updateId + 1,
        date: Math.floor(Date.now() / 1000),
        from: person(from),
        chat: { id: from, type: "private" },
        text,
        ...extra,
      },
    });
  const tap = (from: number, data: string, extra: Json = {}) =>
    push({
      callback_query: {
        id: `tap-${updateId + 1}`,
        from: person(from),
        data,
        message: { chat: { id: from, type: "private" } },
        ...extra,
      },
    });

  const replyTo = (from: number, messageId: number, text: string, extra: Json = {}) =>
    message(from, text, { reply_to_message: { message_id: messageId }, ...extra });

  const reply = (response: NodeHttp.ServerResponse, status: number, body: Json) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };

  const server = NodeHttp.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const path = request.url ?? "";
      const raw = Buffer.concat(chunks);
      const type = request.headers["content-type"] ?? "";
      const body = (
        type.startsWith("multipart/")
          ? Object.fromEntries(
              await new Response(raw, { headers: { "content-type": type } }).formData(),
            )
          : raw.length === 0
            ? {}
            : JSON.parse(raw.toString("utf8"))
      ) as Json;
      // Controls for whoever drives a dev server by hand.
      if (path === "/control/message") {
        return reply(response, 200, { id: message(Number(body.from), String(body.text)) });
      }
      if (path === "/control/tap") {
        return reply(response, 200, { id: tap(Number(body.from), String(body.data)) });
      }
      if (path === "/control/reply") {
        const id = replyTo(Number(body.from), Number(body.messageId), String(body.text));
        return reply(response, 200, { id });
      }
      if (path === "/control/edits") return reply(response, 200, { edits });
      if (path === "/control/sent") return reply(response, 200, { sent });

      const method = /^\/bot[^/]+\/(\w+)$/.exec(path)?.[1] ?? "";
      requests.push({ method, body });
      wake();
      const planned = faults.get(method) ?? faults.get("*");
      if (planned !== undefined) {
        planned.times -= 1;
        if (planned.times <= 0) faults.delete(faults.has(method) ? method : "*");
        const { fault } = planned;
        if (fault.kind === "hang") return;
        if (fault.kind === "drop") return void request.socket.destroy();
        if (fault.kind === "garbage") return void response.end(`not json ${path}`);
        if (fault.kind === "redirect") {
          response.writeHead(302, { location: `${fault.to}${path}` });
          return void response.end();
        }
        return reply(response, fault.code, {
          ok: false,
          error_code: fault.code,
          description: `Refused ${path}`,
          ...(fault.retryAfter === undefined
            ? {}
            : { parameters: { retry_after: fault.retryAfter } }),
        });
      }
      const ok = (result: unknown) => reply(response, 200, { ok: true, result });
      switch (method) {
        case "getMe":
          return ok({ id: 1, is_bot: true, username: "dume_fake_bot" });
        case "getWebhookInfo":
          return ok({ url: fake.webhookUrl });
        case "getUpdates": {
          const offset = Number(body.offset ?? 0);
          confirmed = Math.max(confirmed, offset);
          wake();
          const waiting = () => updates.filter((update) => update.update_id >= offset);
          const answer = () => {
            clearTimeout(timer);
            pollers.delete(answer);
            if (!response.destroyed) ok(waiting().slice(0, Number(body.limit ?? 100)));
          };
          const timer = setTimeout(answer, Number(body.timeout ?? 0) * 1000);
          if (waiting().length > 0 || Number(body.timeout ?? 0) === 0) return answer();
          pollers.add(answer);
          response.on("close", () => {
            clearTimeout(timer);
            pollers.delete(answer);
          });
          return;
        }
        case "sendMessage":
          sent.push({
            messageId: sent.length + 1,
            silent: body.disable_notification === true,
            chatId: Number(body.chat_id),
            text: String(body.text),
            buttons: buttonsOf(body),
          });
          wake();
          return ok({ message_id: sent.length });
        case "sendPhoto":
          photos.push({
            chatId: Number(body.chat_id),
            caption: String(body.caption),
            content: await (body.photo as Blob).text(),
          });
          wake();
          return ok({ message_id: 100_000 + photos.length });
        case "answerCallbackQuery":
          answers.push(String(body.text));
          wake();
          return ok(true);
        case "editMessageText":
          edits.push({
            messageId: Number(body.message_id),
            text: String(body.text),
            buttons: buttonsOf(body),
          });
          wake();
          return ok(true);
        default:
          return reply(response, 404, { ok: false, error_code: 404 });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  const fake: FakeTelegram = {
    url: `http://127.0.0.1:${port}`,
    sent,
    answers,
    requests,
    webhookUrl: "",
    fault: (method, fault, times = Number.POSITIVE_INFINITY) => {
      if (fault === undefined) faults.delete(method);
      else faults.set(method, { fault, times });
    },
    push,
    message,
    tap,
    reply: replyTo,
    edits,
    photos,
    nextSent: (count) => until(() => sent.length >= count).then(() => sent[count - 1]!),
    dealtWith: (id) => until(() => confirmed > id),
    requested: (method) => {
      const before = requests.filter((request) => request.method === method).length;
      return until(() => requests.filter((request) => request.method === method).length > before);
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return fake;
};
