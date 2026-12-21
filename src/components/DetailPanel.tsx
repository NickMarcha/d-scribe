import { StatsPanel } from "./StatsPanel";
import { AiPanel } from "./AiPanel";
import { change, transcriptData, useDoc } from "../recordings/docs";
import { runAiPrompt, useAiRuns } from "../recordings/ai";
import { allTabs, setPanelSection, useWorkspace } from "../workspace/store";

/** Right column: stats and AI prompts for the recording in the active tab. */
export function DetailPanel() {
  const ws = useWorkspace();
  const ref = allTabs(ws.layout).find((t) => t.id === ws.activeTabId)?.ref;
  const path = ref?.kind === "recording" ? ref.path : null;
  const doc = useDoc(path);
  const aiRuns = useAiRuns();
  if (!path || !doc) return null;
  const state = doc.state;
  const aiRun = aiRuns[path];

  return (
    <aside className="detail-panel" aria-label="Details">
      <div className="detail-tabs">
        <button type="button" className={ws.panelSection === "stats" ? "active" : ""} onClick={() => setPanelSection("stats")}>
          Stats
        </button>
        <button type="button" className={ws.panelSection === "ai" ? "active" : ""} onClick={() => setPanelSection("ai")}>
          AI
        </button>
      </div>
      <div className="detail-body">
        {ws.panelSection === "stats" ? (
          <StatsPanel segments={state.segments} texts={state.transcript_texts} collapsed={false} />
        ) : (
          <AiPanel
            key={path}
            data={transcriptData(state)}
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
