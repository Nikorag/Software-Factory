import { resolveSecret, saveSecret, type SecretSource } from "../service/secrets.js";

type Ch = { id: string; type: "slack" | "webhook" | "email" };

/** One keychain service per profile; one account per channel (`slack:<id>`, `webhook:<id>`, `smtp:<id>`). */
export const notifyService = (profile = process.env.FACTORY_PROFILE ?? "default") => `software-factory-notify-${profile}`;
/** What a channel keeps in the keychain: the Slack/webhook URL (it may carry a token), or the SMTP password. */
export const notifySecretKind = (type: Ch["type"]) => (type === "email" ? "smtp" : type);

export const notifySecretSource = (channel: Ch, profile?: string): SecretSource => ({
  envName: `FACTORY_NOTIFY_${channel.id.toUpperCase().replace(/-/g, "_")}`,
  keychainService: notifyService(profile),
  keychainAccount: `${notifySecretKind(channel.type)}:${channel.id}`,
});
export const notifySecret = (channel: Ch, profile?: string): string | undefined => resolveSecret(notifySecretSource(channel, profile));
export const saveNotifySecret = (channel: Ch, value: string, profile?: string, deps?: Parameters<typeof saveSecret>[2]): void => saveSecret(notifySecretSource(channel, profile), value, deps);
