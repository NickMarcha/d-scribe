import { applies, callsLabel, saveRules, toggled, useRules, type RuleItem, type RulesKey } from "../rules";
import { setStatus } from "../status";

/**
 * One button that puts a server, channel or person on a switch's list or takes it off, worded
 * for what it will do: "Don't auto-record calls with Alex", "Auto-record calls in general".
 */
export function RuleShortcut({ settingKey, item, onDone }: { settingKey: RulesKey; item: RuleItem; onDone?: () => void }) {
  const rules = useRules(settingKey);
  const on = applies(rules, item);
  const calls = callsLabel(item);
  const label =
    settingKey === "auto_record_rules"
      ? on
        ? `Don't auto-record ${calls}`
        : `Auto-record ${calls}`
      : on
        ? `Don't transcribe ${calls} while recording`
        : `Transcribe ${calls} while recording`;
  return (
    <button
      type="button"
      onClick={() => {
        saveRules(settingKey, toggled(rules, item)).catch((e) => setStatus(`Could not save: ${e}`));
        onDone?.();
      }}
    >
      {label}
    </button>
  );
}
