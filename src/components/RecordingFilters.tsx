import { useCallback, useMemo, useState } from "react";
import { Menu } from "./Menu";
import type { ProjectMeta } from "./RecordingsOverview";

function uniqueSorted(values: (string | null | undefined)[]) {
  return [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));
}

/**
 * Server, channel, person and saved-only filters over recordings: `menu` is the Filters button,
 * `bar` the "Showing ..." line with Clear, `matches` tells whether a recording passes.
 */
export function useRecordingFilters(projects: ProjectMeta[]) {
  const [server, setServer] = useState("");
  const [channel, setChannel] = useState("");
  const [person, setPerson] = useState("");
  const [savedOnly, setSavedOnly] = useState(false);

  const servers = useMemo(() => uniqueSorted(projects.map((p) => p.guild_name)), [projects]);
  const channels = useMemo(
    () => uniqueSorted(projects.filter((p) => !server || p.guild_name === server).map((p) => p.channel_name)),
    [projects, server],
  );
  const people = useMemo(() => uniqueSorted(projects.flatMap((p) => p.speakers)), [projects]);

  const matches = useCallback(
    (p: ProjectMeta) =>
      (!server || p.guild_name === server) &&
      (!channel || p.channel_name === channel) &&
      (!person || p.speakers.includes(person)) &&
      (!savedOnly || p.saved),
    [server, channel, person, savedOnly],
  );

  const filtering = !!(server || channel || person || savedOnly);
  const filterSummary = [server, channel, person, savedOnly ? "Saved only" : ""].filter(Boolean).join(", ");
  function clearFilters() {
    setServer("");
    setChannel("");
    setPerson("");
    setSavedOnly(false);
  }

  const menu = (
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
  );
  const bar = filtering ? (
    <p className="recordings-filtering">
      <span>Showing {filterSummary}</span>
      <button type="button" className="link-button" onClick={clearFilters}>
        Clear
      </button>
    </p>
  ) : null;

  return { matches, menu, bar, filtering };
}
