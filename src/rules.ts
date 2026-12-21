import { setSetting, useSetting } from "./settingsStore";

/**
 * Which calls Auto-record and Transcribe while recording apply to (`auto_record_rules`,
 * `auto_transcribe_rules`). The backend matches them (`rule_matches` in `auto_record.rs`).
 */
export type RuleKind = "server" | "channel" | "person";

export interface RuleItem {
  kind: RuleKind;
  id: string;
  /** For showing the list; never matched on. */
  name: string;
}

export interface Rules {
  /** "except": every call but the listed ones; "only": just the listed ones. */
  mode: "except" | "only";
  items: RuleItem[];
}

export type RulesKey = "auto_record_rules" | "auto_transcribe_rules";

export const NO_RULES: Rules = { mode: "except", items: [] };

export function useRules(key: RulesKey): Rules {
  return useSetting<Rules>(key) ?? NO_RULES;
}

export function saveRules(key: RulesKey, rules: Rules) {
  return setSetting(key, rules);
}

const same = (a: RuleItem, b: RuleItem) => a.kind === b.kind && a.id === b.id;

export function isListed(rules: Rules, item: RuleItem) {
  return rules.items.some((i) => same(i, item));
}

/** Whether the switch applies to calls that only this item describes. */
export function applies(rules: Rules, item: RuleItem) {
  return rules.mode === "except" ? !isListed(rules, item) : isListed(rules, item);
}

/** Adds the item, or takes it off the list. */
export function toggled(rules: Rules, item: RuleItem): Rules {
  return isListed(rules, item)
    ? { ...rules, items: rules.items.filter((i) => !same(i, item)) }
    : { ...rules, items: [...rules.items, item] };
}

/** "calls with Alex", "calls in general", "calls on Alpha server". */
export function callsLabel(item: RuleItem) {
  if (item.kind === "person") return `calls with ${item.name}`;
  if (item.kind === "channel") return `calls in ${item.name}`;
  return `calls on ${item.name}`;
}
