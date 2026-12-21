import { useMemo, useState } from "react";
import { GuildIcon } from "./Avatar";
import { Menu } from "./Menu";
import { openContextMenu } from "./ContextMenu";
import "./RecordingsOverview.css";

export interface ProjectMeta {
  name: string;
  path: string;
  title: string | null;
  guild_name: string | null;
  channel_name: string | null;
  /** Discord channel type: 1=dm, 2=guild_voice, 3=group_dm */
  channel_type: number | null;
  created_at: number;
  saved: boolean;
  duration_ms: number;
  /** Names of everyone who spoke, most talk time first. */
  speakers: string[];
  /** User ids of `speakers`, in the same order. */
  speaker_ids: string[];
  /** Names of everyone else in the call. */
  others: string[];
  /** Everyone in the call except you, by user id, with the name they show under. */
  people: Record<string, string>;
  guild_id: string | null;
  channel_id: string | null;
  transcribed: boolean;
  size_bytes: number;
}

interface RecordingsOverviewProps {
  projects: ProjectMeta[];
  retentionDays: number;
  maxGb: number;
  /** `background`: open without focusing (Ctrl+click, middle click). `side`: in a new pane. */
  onOpen: (path: string, how?: { background?: boolean; side?: boolean }) => void;
  onSetSaved: (path: string, saved: boolean) => void;
  /** The recording in the active tab, marked in the list. */
  activePath: string | null;
  onDelete: (path: string) => void;
}

const MAX_SPEAKERS_SHOWN = 4;

/** Where a recording happened: "Server / channel", "Call with Name", or the kind of call. */
export function placeLabel(p: {
  guild_name: string | null;
  channel_name: string | null;
  channel_type: number | null;
  others: string[];
}) {
  const withOthers = p.others.length > 0 ? `with ${p.others.join(", ")}` : "";
  if (p.guild_name || p.channel_type === 2) {
    return [p.guild_name ?? "Unknown server", p.channel_name].filter(Boolean).join(" / ");
  }
  if (p.channel_type === 1) return withOthers ? `Call ${withOthers}` : "Direct call";
  if (p.channel_type === 3) return p.channel_name ? `Group call: ${p.channel_name}` : `Group call ${withOthers}`.trim();
  return p.channel_name ?? "Unknown channel";
}

function formatDuration(ms: number) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return "< 1 min";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function formatSize(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(d: Date) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (dayKey(d) === dayKey(today)) return "Today";
  if (dayKey(d) === dayKey(yesterday)) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
}

function uniqueSorted(values: (string | null | undefined)[]) {
  return [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));
}

/** All recordings grouped by day, with search and server / channel / person filters. */
export function RecordingsOverview({ projects, retentionDays, maxGb, activePath, onOpen, onSetSaved, onDelete }: RecordingsOverviewProps) {
  const [query, setQuery] = useState("");
  const [server, setServer] = useState("");
  const [channel, setChannel] = useState("");
  const [person, setPerson] = useState("");
  const [savedOnly, setSavedOnly] = useState(false);

  const servers = useMemo(() => uniqueSorted(projects.map((p) => p.guild_name)), [projects]);
  const channels = useMemo(
    () => uniqueSorted(projects.filter((p) => !server || p.guild_name === server).map((p) => p.channel_name)),
    [projects, server]
  );
  const people = useMemo(() => uniqueSorted(projects.flatMap((p) => p.speakers)), [projects]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return projects.filter((p) => {
      if (server && p.guild_name !== server) return false;
      if (channel && p.channel_name !== channel) return false;
      if (person && !p.speakers.includes(person)) return false;
      if (savedOnly && !p.saved) return false;
      if (!q) return true;
      return [p.title, p.name, p.guild_name, p.channel_name, ...p.speakers].some((v) => v?.toLowerCase().includes(q));
    });
  }, [projects, query, server, channel, person, savedOnly]);

  const days = useMemo(() => {
    const groups: { key: string; label: string; items: ProjectMeta[] }[] = [];
    for (const p of [...filtered].sort((a, b) => b.created_at - a.created_at)) {
      const d = new Date(p.created_at * 1000);
      const key = p.created_at > 0 ? dayKey(d) : "unknown";
      let group = groups[groups.length - 1];
      if (!group || group.key !== key) {
        group = { key, label: p.created_at > 0 ? dayLabel(d) : "Unknown date", items: [] };
        groups.push(group);
      }
      group.items.push(p);
    }
    return groups;
  }, [filtered]);

  const unsavedBytes = projects.filter((p) => !p.saved).reduce((sum, p) => sum + p.size_bytes, 0);
  const filtering = !!(server || channel || person || savedOnly);
  const filterSummary = [server, channel, person, savedOnly ? "Saved only" : ""].filter(Boolean).join(", ");
  function clearFilters() {
    setServer("");
    setChannel("");
    setPerson("");
    setSavedOnly(false);
  }

  if (projects.length === 0) {
    return <p className="recordings-empty">No recordings yet.</p>;
  }

  return (
    <div className="recordings">
      <div className="recordings-search">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search titles, people, places"
          aria-label="Search recordings"
        />
        <Menu label="Filters" title="Show only some recordings" active={filtering}>
          {() => (
            <div className="recordings-filters">
              <label className="menu-field">
                Server
                <select
                  value={server}
                  onChange={(e) => {
                    setServer(e.target.value);
                    setChannel("");
                  }}
                >
                  <option value="">All</option>
                  {servers.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
              <label className="menu-field">
                Channel
                <select value={channel} onChange={(e) => setChannel(e.target.value)}>
                  <option value="">All</option>
                  {channels.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="menu-field">
                Person
                <select value={person} onChange={(e) => setPerson(e.target.value)}>
                  <option value="">Everyone</option>
                  {people.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
              <label className="menu-field recordings-saved-only">
                Saved only
                <input type="checkbox" checked={savedOnly} onChange={(e) => setSavedOnly(e.target.checked)} />
              </label>
            </div>
          )}
        </Menu>
      </div>
      {filtering && (
        <p className="recordings-filtering">
          <span>Showing {filterSummary}</span>
          <button type="button" className="link-button" onClick={clearFilters}>
            Clear
          </button>
        </p>
      )}

      {days.length === 0 && <p className="recordings-empty">No recordings match.</p>}

      {days.map((day) => (
        <section key={day.key} className="recordings-day">
          <h4>{day.label}</h4>
          <ul>
            {day.items.map((p) => {
              const shown = p.speakers.slice(0, MAX_SPEAKERS_SHOWN);
              const more = p.speakers.length - shown.length;
              const name = p.title || placeLabel(p);
              const items = (close: () => void, withOpen: boolean) => (
                <>
                  {withOpen && (
                    <button type="button" onClick={() => { close(); onOpen(p.path); }}>
                      Open
                    </button>
                  )}
                  <button type="button" onClick={() => { close(); onOpen(p.path, { background: true }); }}>
                    Open in new tab
                  </button>
                  <button type="button" onClick={() => { close(); onOpen(p.path, { side: true }); }}>
                    Open to the side
                  </button>
                  <div className="menu-separator" />
                  <button type="button" onClick={() => { close(); onSetSaved(p.path, !p.saved); }}>
                    {p.saved ? "Unsave" : "Save"}
                  </button>
                  <button type="button" className="menu-danger" onClick={() => { close(); onDelete(p.path); }}>
                    Delete
                  </button>
                </>
              );
              return (
                <li
                  key={p.path}
                  onContextMenu={(e) => openContextMenu(e, (close) => items(close, true))}
                  className={`recording-row${p.path === activePath ? " recording-row--active" : ""}`}>
                  <button
                    type="button"
                    className="recording-open"
                    onClick={(e) => onOpen(p.path, { background: e.ctrlKey || e.metaKey })}
                    onAuxClick={(e) => {
                      if (e.button === 1) onOpen(p.path, { background: true });
                    }}
                  >
                    <span className="recording-place">
                      <GuildIcon guildId={p.guild_id} />
                      {name}
                      {p.saved && <span className="recording-tag">Saved</span>}
                    </span>
                    {p.title && <span className="recording-place-sub">{placeLabel(p)}</span>}
                    <span className="recording-people">
                      {shown.length > 0 ? shown.join(", ") : "Nobody spoke"}
                      {more > 0 && ` and ${more} more`}
                    </span>
                    <span className="recording-info">
                      {p.created_at > 0
                        ? new Date(p.created_at * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
                        : ""}
                      {", "}
                      {formatDuration(p.duration_ms)}
                      {!p.transcribed && ", not transcribed"}
                    </span>
                  </button>
                  <Menu label="..." ariaLabel={`Options for ${name}`} title="Open, save or delete">
                    {(close) => items(close, false)}
                  </Menu>
                </li>
              );
            })}
          </ul>
        </section>
      ))}

      <p className="field-hint recordings-footer">
        Unsaved recordings use {formatSize(unsavedBytes)}. They are deleted after {retentionDays} days
        {maxGb > 0 ? `, or sooner when they use more than ${maxGb} GB` : ""}. Saved ones are kept until you delete
        them.
      </p>
    </div>
  );
}
