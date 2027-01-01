// A fake Telegram on loopback, to try Telegram remote control on a dev server without a real bot.
//
//   node apps/server/scripts/fake-telegram.ts [port]        (default 8788)
//   DUME_TELEGRAM_DEV_URL=http://127.0.0.1:8788 vp run dev
//
// Connect with the made-up token it prints. To act as the phone:
//   curl -d '{"from":1001,"text":"/start <code from the pairing link>"}' http://127.0.0.1:8788/control/message
//   curl -d '{"from":1001,"text":"/status"}' http://127.0.0.1:8788/control/message
//   curl -d '{"from":1001,"data":"<button data>"}' http://127.0.0.1:8788/control/tap
//   curl http://127.0.0.1:8788/control/sent
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a few lines run by hand, outside Effect
import * as NodeCrypto from "node:crypto";

import { startFakeTelegram } from "../src/telegram/FakeTelegram.ts";

const fake = await startFakeTelegram({ port: Number(process.argv[2] ?? 8788) });
process.stdout.write(
  `Fake Telegram at ${fake.url}\nMade-up token: 123456:${NodeCrypto.randomBytes(24).toString("base64url")}\n`,
);
