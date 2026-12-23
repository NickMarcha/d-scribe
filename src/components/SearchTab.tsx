import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useRecordings } from "../recordings/list";
import { nameOf, usePeople } from "../people";
import { setSearchQuery, showLine, useSearchQuery } from "../search/store";
import { hasAllWords, words } from "../search/words";
import { openTab } from "../workspace/store";
import { useRecordingFilters } from "./RecordingFilters";
import { placeLabel, type ProjectMeta } from "./RecordingsOverview";
import { highlight } from "./Transcript";
import { formatMs } from "./transcriptOps";
import { openContextMenu } from "./ContextMenu";
import "./SearchTab.css";

type Match = { index: number; start_ms: number; user_id: string; text: string };
type Hit = { path: string; created_at: number; matches: Match[]; total: number };

/** Lines shown per recording; the rest are a click away in the recording itself. */
const LINES_PER_RECORDING = 5;
/** Wait this long after typing stops before searching. */
const DEBOUNCE_MS = 250;

/**
 * Search across every transcript, in its own tab: lines that hold all the words, grouped by
 * recording, newest first, and recordings with someone whose name matches. The same filters as
 * the recordings list. Clicking a line opens the recording at that line.
 */
export function SearchTab() {
  const query = useSearchQuery();
  const recordings = useRecordings();
  usePeople();
  const filters = useRecordingFilters(recordings);
  const [hits, setHits] = useState<{ query: string; hits: Hit[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ws = useMemo(() => words(query), [query]);

  useEffect(() => {
    if (ws.length === 0) {
      setHits(null);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      invoke<Hit[]>("search_recordings", { query, perRecording: LINES_PER_RECORDING }).then(
        (found) => {
          if (!current) return;
          setHits({ query, hits: found });
          setError(null);
        },
        (e) => current && setError(String(e)),
      );
    }, DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, ws.length]);

  const results = useMemo(() => {
    if (!hits) return [];
    const byPath = new Map(hits.hits.map((h) => [h.path, h]));
    const rows: { meta: ProjectMeta; hit?: Hit; with: string[] }[] = [];
    for (const meta of recordings) {
      if (!filters.matches(meta)) continue;
      const hit = byPath.get(meta.path);
      const withNames = Object.values(meta.people).filter((name) => hasAllWords(name, ws));
      if (hit || withNames.length > 0) rows.push({ meta, hit, with: withNames });
    }
    return rows.sort((a, b) => b.meta.created_at - a.meta.created_at);
  }, [hits, recordings, filters.matches, ws]);

  const lineCount = results.reduce((n, r) => n + (r.hit?.total ?? 0), 0);
  const searching = ws.length > 0 && hits?.query !== query;
  const shownQuery = hits?.query ?? query;

  return (
    <div className="tab-page search-tab">
      <div className="session-head">
        <div className="recordings-search">
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search every transcript"
            aria-label="Search every transcript"
          />
          {filters.menu}
        </div>
        {filters.bar}
      </div>
      <div className="tab-scroll">
        <div className="search-results">
          {error ? (
            <p className="search-summary">Could not search: {error}</p>
          ) : ws.length === 0 ? (
            <p className="search-summary">Finds lines with all of your words in every transcript, and calls with people whose name matches.</p>
          ) : searching && !hits ? (
            <p className="search-summary">Searching...</p>
          ) : results.length === 0 ? (
            <p className="search-summary">Nothing found.</p>
          ) : (
            <p className="search-summary" role="status">
              {lineCount === 1 ? "1 line" : `${lineCount} lines`} in {results.length === 1 ? "1 recording" : `${results.length} recordings`}
            </p>
          )}
          {ws.length > 0 &&
            results.map(({ meta, hit, with: withNames }) => {
              const title = meta.title || placeLabel(meta);
              const nameIn = (id: string) => meta.people[id] ?? nameOf(id);
              const more = hit ? hit.total - hit.matches.length : 0;
              return (
                <section key={meta.path} className="search-hit" aria-label={title}>
                  <div className="search-hit-head">
                    <button
                      type="button"
                      className="search-hit-title"
                      onClick={() => openTab({ kind: "recording", path: meta.path })}
                      onContextMenu={(e) =>
                        openContextMenu(e, (close) => (
                          <>
                            <button type="button" onClick={() => { close(); openTab({ kind: "recording", path: meta.path }); }}>
                              Open
                            </button>
                            <button type="button" onClick={() => { close(); openTab({ kind: "recording", path: meta.path }, { split: "right" }); }}>
                              Open to the side
                            </button>
                          </>
                        ))
                      }
                    >
                      {title}
                    </button>
                    <span className="search-hit-date">
                      {new Date(meta.created_at * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                    </span>
                  </div>
                  {withNames.length > 0 && <p className="search-with">With {withNames.join(", ")}</p>}
                  {hit && (
                    <ul className="search-lines">
                      {hit.matches.map((m) => (
                        <li key={m.index}>
                          <button type="button" className="search-line" onClick={() => showLine(meta.path, m.index, shownQuery)}>
                            <span className="search-line-time">{formatMs(m.start_ms)}</span>
                            <span className="search-line-name">{nameIn(m.user_id)}</span>
                            <span className="search-line-text">{highlight(m.text, shownQuery)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {hit && more > 0 && (
                    <button type="button" className="link-button search-more" onClick={() => showLine(meta.path, hit.matches[0].index, shownQuery)}>
                      {more === 1 ? "1 more line" : `${more} more lines`} in this recording
                    </button>
                  )}
                </section>
              );
            })}
        </div>
      </div>
    </div>
  );
}
