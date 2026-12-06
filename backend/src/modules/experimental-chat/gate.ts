import { env } from "../../config/env.js";

const objectIdPattern = /^[a-f0-9]{24}$/i;

export const isAccountId = (value: string): boolean => objectIdPattern.test(value);

export function createExperimentalChatGate(config: {
  environment: string;
  enabled: string;
  accountIds: string;
  hasCustomAccessTokenSecret: boolean;
}) {
  const accountIds = config.accountIds.split(",").map((id) => id.trim().toLowerCase()).filter(Boolean);
  const allowed = new Set(accountIds);
  const enabled = (config.environment === "development" || config.environment === "test")
    && config.enabled === "true"
    && config.hasCustomAccessTokenSecret
    && accountIds.length > 0
    && accountIds.every(isAccountId);

  return (userId: string): boolean => enabled && allowed.has(userId.toLowerCase());
}

export const canUseExperimentalChat = createExperimentalChatGate({
  environment: env.NODE_ENV,
  enabled: env.EXPERIMENTAL_CHAT_ENABLED,
  accountIds: env.EXPERIMENTAL_CHAT_ACCOUNT_IDS,
  hasCustomAccessTokenSecret: env.hasCustomAccessTokenSecret
});

export function configuredExperimentalAccountIds() {
  return [...new Set(env.EXPERIMENTAL_CHAT_ACCOUNT_IDS.split(",")
    .map((id) => id.trim().toLowerCase()).filter(canUseExperimentalChat))];
}
