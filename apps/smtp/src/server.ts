import { readFileSync } from "node:fs";
import { env, sharedInboxDomain } from "@millionsend/config";
import { checkAbuseRulesAtBoot, deriveInboxKeys } from "@millionsend/core";
import { getDb } from "@millionsend/db";
import { EMAIL_SEND_PRIORITY, Queue } from "@millionsend/queue";
import { createKeyringFromEnv } from "@millionsend/ses";
import { createSmtpServer } from "./smtp.js";

// Throws on missing encryption configuration, so boot fails before any
// listener starts.
const keyring = createKeyringFromEnv(env);
console.log(checkAbuseRulesAtBoot());

// The relay is an email.send producer, so the queue is unconditional.
const queue = await Queue.start(env.DATABASE_URL);

const certPath = env.SMTP_TLS_CERT_PATH;
const keyPath = env.SMTP_TLS_KEY_PATH;
if (!certPath && !env.SMTP_ALLOW_INSECURE_AUTH) {
  throw new Error(
    "SMTP requires TLS; set SMTP_TLS_CERT_PATH and SMTP_TLS_KEY_PATH, or explicitly set SMTP_ALLOW_INSECURE_AUTH=true only on a trusted private network",
  );
}

const server = createSmtpServer({
  db: getDb(),
  keyring,
  isCloud: env.IS_CLOUD,
  enqueueEmailSend: async (emailId, opts) => {
    await queue.send(
      "email.send",
      { emailId },
      {
        dedupeKey: emailId,
        priority: opts?.bulk ? EMAIL_SEND_PRIORITY.bulk : EMAIL_SEND_PRIORITY.transactional,
        ...(opts?.startAfter ? { startAfter: opts.startAfter } : {}),
      },
    );
  },
  ...(certPath && keyPath
    ? { tls: { cert: readFileSync(certPath), key: readFileSync(keyPath) } }
    : {}),
  allowInsecureAuth: env.SMTP_ALLOW_INSECURE_AUTH,
  proxyFrom: env.SMTP_PROXY_FROM,
  onboardingEmailFrom: env.ONBOARDING_EMAIL_FROM,
  rateLimitPerMinute: env.API_RATE_LIMIT_PER_MINUTE,
  inboxKeys: deriveInboxKeys(Buffer.from(env.MASTER_ENCRYPTION_KEY, "base64")),
  sharedInboxDomain: sharedInboxDomain(),
});

server.on("error", (err) => {
  console.error("smtp server error", err);
});

server.listen(env.SMTP_PORT, () => {
  console.log(`millionsend smtp listening on :${env.SMTP_PORT}`);
});
