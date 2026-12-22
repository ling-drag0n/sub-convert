import { useMailSettings } from "./use-mail-settings.mjs";
import { useSmsSettings } from "./use-sms-settings.mjs";
import { useSub2ApiSettings } from "./use-sub2api-settings.mjs";
import { writePersonalSettings } from "../../personal-settings.mjs";

export function useSettingsController({
  ready,
  features,
  identity,
  scope,
  setError,
  setNotice,
  accountProxyUrl,
}) {
  const isAdmin = identity?.kind === "admin";
  const sms = useSmsSettings({ features, scope, isAdmin });
  const mail = useMailSettings({ features, scope, isAdmin });
  const sub2api = useSub2ApiSettings({ ready, features, scope, isAdmin, setError, setNotice });

  return {
    ...sms,
    ...mail,
    ...sub2api,
    integrationPayload: {
      mail: mail.mailIntegration,
      sms: sms.smsIntegration,
      sub2api: sub2api.sub2apiIntegration,
    },
    accountProxyUrl,
    setAccountProxyUrl(value) {
      try {
        writePersonalSettings(scope, { proxyUrl: String(value || "") });
        setError("");
      } catch (error) {
        setError(error.message);
      }
    },
  };
}
