import { useMemo, useState } from "react";
import { discordName, personName, usePeople } from "../people";
import { useRecordings } from "../recordings/list";
import { openTab, useWorkspace, allTabs } from "../workspace/store";
import { Avatar } from "./Avatar";
import { openContextMenu } from "./ContextMenu";
import "./People.css";

/** Everyone you have recorded, most recent first, with how many recordings you share. */
export function PeopleList() {
  const all = usePeople();
  const recordings = useRecordings();
  const ws = useWorkspace();
  const [query, setQuery] = useState("");
  const activeRef = allTabs(ws.layout).find(
    (t) => t.id === ws.activeTabId,
  )?.ref;

  const rows = useMemo(() => {
    const byId = new Map<string, { id: string; count: number; last: number }>();
    for (const r of recordings) {
      for (const id of Object.keys(r.people ?? {})) {
        const row = byId.get(id) ?? { id, count: 0, last: 0 };
        row.count += 1;
        row.last = Math.max(row.last, r.created_at);
        byId.set(id, row);
      }
    }
    for (const [id, p] of Object.entries(all))
      if (!p.you && !byId.has(id)) byId.set(id, { id, count: 0, last: p.last_seen ?? 0 });
    return [...byId.values()]
      .map((row) => ({
        ...row,
        name: personName(row.id, recordings),
        discord: discordName(row.id),
      }))
      .sort((a, b) => b.last - a.last || a.name.localeCompare(b.name));
  }, [all, recordings]);

  const q = query.trim().toLowerCase();
  const shown = q
    ? rows.filter((r) =>
        [r.name, r.discord, all[r.id]?.username].some((v) =>
          v?.toLowerCase().includes(q),
        ),
      )
    : rows;

  return (
    <div className="people-list">
      <div className="recordings-search">
        <input
          type="search"
          placeholder="Search people"
          aria-label="Search people"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {rows.length === 0 ? (
        <p className="recordings-empty">People you record show up here.</p>
      ) : shown.length === 0 ? (
        <p className="recordings-empty">Nobody matches.</p>
      ) : (
        <ul className="people-rows">
          {shown.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                className={`people-row${activeRef?.kind === "person" && activeRef.userId === r.id ? " active" : ""}`}
                onClick={() => openTab({ kind: "person", userId: r.id })}
                onContextMenu={(e) =>
                  openContextMenu(e, (close) => (
                    <>
                      <button type="button" onClick={() => { close(); openTab({ kind: "person", userId: r.id }); }}>
                        Open
                      </button>
                      <button type="button" onClick={() => { close(); openTab({ kind: "person", userId: r.id }, { background: true }); }}>
                        Open in new tab
                      </button>
                      <button type="button" onClick={() => { close(); openTab({ kind: "person", userId: r.id }, { split: "right" }); }}>
                        Open to the side
                      </button>
                    </>
                  ))
                }
              >
                <Avatar
                  userId={r.id}
                  name={r.name}
                  hash={all[r.id]?.avatar ?? null}
                  size={32}
                />
                <span className="people-row-text">
                  <span className="people-row-name">{r.name}</span>
                  <span className="people-row-meta">
                    {[
                      r.discord && r.discord !== r.name ? r.discord : null,
                      `${r.count} ${r.count === 1 ? "recording" : "recordings"}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
