import { useMemo } from "react";
import { StatsPanel } from "./StatsPanel";
import { AiPanel } from "./AiPanel";
import { openContextMenu } from "./ContextMenu";
import { Menu } from "./Menu";
import { SpeakerPopover } from "./SpeakerPopover";
import { Avatar } from "./Avatar";
import { avatarHash } from "../images";
import { formatMs } from "./transcriptOps";
import { change, transcriptData, useDoc } from "../recordings/docs";
import { runAiPrompt, useAiRuns } from "../recordings/ai";
import { useNames } from "../people";
import { allTabs, setPanelSection, useWorkspace, type WorkspaceState } from "../workspace/store";
import type { SessionState } from "../types";

const SECTIONS: [WorkspaceState["panelSection"], string][] = [
  ["speakers", "Speakers"],
  ["stats", "Stats"],
  ["ai", "AI"],
];

/** Right column: speakers, stats and AI prompts for the recording in the active tab. */
export function DetailPanel() {
  const ws = useWorkspace();
  const ref = allTabs(ws.layout).find((t) => t.id === ws.activeTabId)?.ref;
  const path = ref?.kind === "recording" ? ref.path : null;
  const doc = useDoc(path);
  const aiRuns = useAiRuns();
  const nameOf = useNames(doc?.state);
  // Stats and AI prompts read names from the segments, so give them the names people show under.
  const named = useMemo(
    () => doc && { ...doc.state, segments: doc.state.segments.map((s) => ({ ...s, speaker_name: nameOf(s.user_id) })) },
    [doc, nameOf],
  );
  if (!path || !doc || !named) return null;
  const state = doc.state;
  const aiRun = aiRuns[path];

  return (
    <aside className="detail-panel" aria-label="Details">
      <div className="detail-tabs">
        {SECTIONS.map(([id, label]) => (
          <button key={id} type="button" className={ws.panelSection === id ? "active" : ""} onClick={() => setPanelSection(id)}>
            {label}
          </button>
        ))}
      </div>
      <div className="detail-body">
        {ws.panelSection === "speakers" ? (
          <SpeakersPanel path={path} state={state} nameOf={nameOf} />
        ) : ws.panelSection === "stats" ? (
          <StatsPanel segments={named.segments} texts={state.transcript_texts} collapsed={false} />
        ) : (
          <AiPanel
            key={path}
            data={transcriptData(named)}
            outputs={state.ai_outputs ?? []}
            running={!!aiRun?.running}
            error={aiRun?.error ?? ""}
            onRun={(command, input, promptName) => runAiPrompt(path, command, input, promptName)}
            onDelete={(index) => change(path, (s) => ({ ...s, ai_outputs: (s.ai_outputs ?? []).filter((_, i) => i !== index) }))}
          />
        )}
      </div>
    </aside>
  );
}

/** Everyone in the recording, most talk time first; click a name to rename them. */
function SpeakersPanel({ path, state, nameOf }: { path: string; state: SessionState; nameOf: (id: string) => string }) {
  const talk = new Map<string, number>();
  for (const id of [...Object.keys(state.participants ?? {}), ...Object.keys(state.user_labels ?? {})]) talk.set(id, 0);
  for (const s of state.segments) talk.set(s.user_id, (talk.get(s.user_id) ?? 0) + (s.end_ms - s.start_ms));
  const rows = [...talk].sort((a, b) => b[1] - a[1] || nameOf(a[0]).localeCompare(nameOf(b[0])));

  return (
    <div className="speakers-panel">
      <ul>
        {rows.map(([id, ms]) => (
          <li key={id}>
            <div
              className="reader-speaker"
              onContextMenu={(e) => openContextMenu(e, (close) => <SpeakerPopover path={path} rec={state} userId={id} close={close} />)}
            >
              <Avatar userId={id} name={nameOf(id)} hash={avatarHash(id, state)} />
              <Menu label={nameOf(id) + (id === state.self_user_id ? " (you)" : "")} align="left" title="Rename or open this person">
                {(close) => <SpeakerPopover path={path} rec={state} userId={id} close={close} />}
              </Menu>
            </div>
            <span className="people-row-meta">{ms > 0 ? formatMs(ms) : "Didn't speak"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
