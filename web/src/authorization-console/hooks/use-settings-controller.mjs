import { useMailSettings } from "./use-mail-settings.mjs";
import { useSmsSettings } from "./use-sms-settings.mjs";
import { useSub2ApiSettings } from "./use-sub2api-settings.mjs";

export function useSettingsController({
  ready,
  features,
  identity,
  setError,
  setNotice,
  accountProxyUrl,
  setAccountProxyUrl,
}) {
  const isAdmin = identity?.kind === "admin";
  const sms = useSmsSettings({ features, isAdmin });
  const mail = useMailSettings({ ready, isAdmin, setError });
  const sub2api = useSub2ApiSettings({ ready, features, isAdmin, setError, setNotice });

  return {
    ...sms,
    ...mail,
    ...sub2api,
    accountProxyUrl,
    setAccountProxyUrl,
  };
}
