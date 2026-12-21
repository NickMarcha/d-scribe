import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isListed, saveRules, toggled, useRules, type RuleItem, type Rules, type RulesKey } from "../rules";
import type { ProjectMeta } from "../components/RecordingsOverview";
import type { People } from "../people";
import { setStatus } from "../status";

/** Servers, channels and people from your recordings, to put on a list. */
function useChoices() {
  const [choices, setChoices] = useState<{ servers: RuleItem[]; channels: (RuleItem & { server: string })[]; people: RuleItem[] }>({
    servers: [],
    channels: [],
    people: [],
  });
  useEffect(() => {
    Promise.all([invoke<ProjectMeta[]>("list_projects_with_meta_command"), invoke<People>("list_people")])
      .then(([recordings, people]) => {
        const servers = new Map<string, RuleItem>();
        const channels = new Map<string, RuleItem & { server: string }>();
        const persons = new Map<string, RuleItem>();
        for (const r of recordings) {
          if (r.guild_id) servers.set(r.guild_id, { kind: "server", id: r.guild_id, name: r.guild_name || r.guild_id });
          if (r.guild_id && r.channel_id)
            channels.set(r.channel_id, { kind: "channel", id: r.channel_id, name: r.channel_name || r.channel_id, server: r.guild_name || "" });
          for (const [id, name] of Object.entries(r.people ?? {})) persons.set(id, { kind: "person", id, name });
        }
        for (const [id, p] of Object.entries(people)) {
          if (p.you) continue;
          const name = p.alias || p.global_name || p.username || persons.get(id)?.name || id;
          persons.set(id, { kind: "person", id, name });
        }
        const byName = (a: RuleItem, b: RuleItem) => a.name.localeCompare(b.name);
        setChoices({
          servers: [...servers.values()].sort(byName),
          channels: [...channels.values()].sort(byName),
          people: [...persons.values()].sort(byName),
        });
      })
      .catch((e) => console.error("Could not read recordings for the lists:", e));
  }, []);
  return choices;
}

const kindLabel: Record<RuleItem["kind"], string> = { server: "server", channel: "channel", person: "1:1 calls" };

/** One switch's list of calls: "Every call, except these" or "Only these calls". */
export function RuleEditor({ settingKey, label }: { settingKey: RulesKey; label: string }) {
  const rules = useRules(settingKey);
  const choices = useChoices();
  const save = (next: Rules) => saveRules(settingKey, next).catch((e) => setStatus(`Could not save: ${e}`));
  const free = <T extends RuleItem>(items: T[]) => items.filter((i) => !isListed(rules, i));
  const all = [...choices.servers, ...choices.channels, ...choices.people];
  const id = `${settingKey}-mode`;

  return (
    <div className="rules">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={rules.mode} onChange={(e) => save({ ...rules, mode: e.target.value as Rules["mode"] })}>
        <option value="except">Every call, except these</option>
        <option value="only">Only these calls</option>
      </select>
      {rules.items.length > 0 ? (
        <ul className="rules-list" aria-label={label}>
          {rules.items.map((item) => (
            <li key={`${item.kind}-${item.id}`}>
              <span className="rules-name">{item.name}</span>
              <span className="rules-kind">{kindLabel[item.kind]}</span>
              <button type="button" className="link-button" onClick={() => save(toggled(rules, item))} aria-label={`Remove ${item.name}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <span className="field-hint">{rules.mode === "except" ? "No exceptions, so every call." : "Nothing listed yet, so no call."}</span>
      )}
      <select
        aria-label={`Add to ${label.toLowerCase()}`}
        value=""
        onChange={(e) => {
          const [kind, ...rest] = e.target.value.split(":");
          const item = all.find((i) => i.kind === kind && i.id === rest.join(":"));
          if (item) save(toggled(rules, { kind: item.kind, id: item.id, name: item.name }));
        }}
      >
        <option value="">Add a server, channel or person</option>
        {free(choices.servers).length > 0 && (
          <optgroup label="Servers">
            {free(choices.servers).map((i) => (
              <option key={i.id} value={`server:${i.id}`}>
                {i.name}
              </option>
            ))}
          </optgroup>
        )}
        {free(choices.channels).length > 0 && (
          <optgroup label="Channels">
            {free(choices.channels).map((i) => (
              <option key={i.id} value={`channel:${i.id}`}>
                {i.server ? `${i.name} (${i.server})` : i.name}
              </option>
            ))}
          </optgroup>
        )}
        {free(choices.people).length > 0 && (
          <optgroup label="People, for 1:1 calls">
            {free(choices.people).map((i) => (
              <option key={i.id} value={`person:${i.id}`}>
                {i.name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </div>
  );
}
