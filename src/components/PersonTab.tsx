import { useEffect, useState } from "react";
import { personName, setAlias, usePeople } from "../people";
import { useRecordings } from "../recordings/list";
import { openTab } from "../workspace/store";
import { placeLabel } from "./RecordingsOverview";
import { formatMs } from "./transcriptOps";
import { setStatus } from "../status";
import { Avatar } from "./Avatar";
import { RuleShortcut } from "./RuleShortcut";
import "./Session.css";
import "./People.css";

/** One person: the name you gave them, their Discord names and the recordings you share. */
export function PersonTab({ userId }: { userId: string }) {
  const person = usePeople()[userId];
  const recordings = useRecordings();
  const name = personName(userId, recordings);
  const [draft, setDraft] = useState(person?.alias ?? "");

  useEffect(() => setDraft(person?.alias ?? ""), [person?.alias]);

  async function saveAlias() {
    if (draft.trim() === (person?.alias ?? "")) return;
    try {
      await setAlias(userId, draft);
    } catch (e) {
      setStatus(`Could not rename: ${e}`);
    }
  }

  const shared = recordings.filter((r) => r.people?.[userId]);
  const guildNames = new Map(recordings.flatMap((r) => (r.guild_id && r.guild_name ? [[r.guild_id, r.guild_name] as const] : [])));
  const discordRows: [string, string][] = [
    ...(person?.global_name ? [["Display name", person.global_name] as [string, string]] : []),
    ...(person?.username ? [["Username", person.username] as [string, string]] : []),
    ...Object.entries(person?.nicks ?? {}).map(([guild, nick]): [string, string] => [`In ${guildNames.get(guild) ?? "a server"}`, nick]),
  ];

  return (
    <div className="tab-page">
      <div className="session-head">
        <div className="session-head-row">
          <Avatar userId={userId} name={name} hash={person?.avatar ?? null} size={32} />
          <h2 className="session-title">{name}</h2>
        </div>
      </div>
      <div className="tab-scroll">
        <div className="person-page">
          <label className="person-field">
            Name
            <input
              value={draft}
              placeholder={person?.global_name || person?.username || name}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={saveAlias}
              onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
            />
          </label>
          <p className="field-hint">Shows instead of their Discord name in every recording. Leave empty to use the Discord name.</p>

          <h3>Calls with {name}</h3>
          <div className="person-rules">
            <RuleShortcut settingKey="auto_record_rules" item={{ kind: "person", id: userId, name }} />
            <RuleShortcut settingKey="auto_transcribe_rules" item={{ kind: "person", id: userId, name }} />
          </div>
          <p className="field-hint">
            For your 1:1 calls with {name}, when Auto-record or Transcribe while recording is on. Group calls and
            server channels follow their own lists in Settings.
          </p>

          <h3>On Discord</h3>
          {discordRows.length === 0 ? (
            <p className="field-hint">No Discord names kept yet. They are kept from the next call you record with them.</p>
          ) : (
            <dl className="person-names">
              {discordRows.map(([label, value]) => (
                <div key={label} className="person-names-row">
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}

          <h3>Recordings together</h3>
          {shared.length === 0 ? (
            <p className="field-hint">None.</p>
          ) : (
            <ul className="person-recordings">
              {shared.map((r) => (
                <li key={r.path}>
                  <button
                    type="button"
                    onClick={(e) => openTab({ kind: "recording", path: r.path }, { background: e.ctrlKey || e.metaKey })}
                    onAuxClick={(e) => e.button === 1 && openTab({ kind: "recording", path: r.path }, { background: true })}
                  >
                    <span className="people-row-name">{r.title || placeLabel(r)}</span>
                    <span className="people-row-meta">
                      {new Date(r.created_at * 1000).toLocaleDateString()} · {formatMs(r.duration_ms)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
