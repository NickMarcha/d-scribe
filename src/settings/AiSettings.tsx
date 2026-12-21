import { setSetting, useSetting } from "../settingsStore";
import { DEFAULT_AI_COMMAND, DEFAULT_AI_PROMPTS, type AiPrompt } from "../components/aiConfig";

/** The AI command and prompts. Each change is saved as it's made. */
export function AiSettings() {
  const command = useSetting<string>("ai_command") ?? DEFAULT_AI_COMMAND;
  const prompts = useSetting<AiPrompt[]>("ai_prompts") ?? DEFAULT_AI_PROMPTS;
  const setCommand = (value: string) => setSetting("ai_command", value);
  const setPrompts = (fn: (list: AiPrompt[]) => AiPrompt[]) => setSetting("ai_prompts", fn(prompts));

  function updatePrompt(id: string, changes: Partial<AiPrompt>) {
    setPrompts((list) => list.map((p) => (p.id === id ? { ...p, ...changes } : p)));
  }

  return (
    <>
          <p className="settings-hint">
            d-scribe runs a command-line AI tool you already have. It sends the prompt and transcript on stdin and
            shows what the tool prints.
          </p>
          <div className="form-group">
            <label htmlFor="ai-command">Command</label>
            <input
              id="ai-command"
              type="text"
              className="ai-command-input"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              spellCheck={false}
            />
            <span className="field-hint">
              Default is Claude Code. Other examples: <code>ollama run llama3.1</code>, <code>llm -m gpt-4o-mini</code>,{" "}
              <code>gemini</code>.{" "}
              {command !== DEFAULT_AI_COMMAND && (
                <button type="button" className="link-button" onClick={() => setCommand(DEFAULT_AI_COMMAND)}>
                  Use default
                </button>
              )}
            </span>
          </div>

          <h4 className="settings-subsection">Prompts</h4>
          {prompts.map((p) => (
            <div key={p.id} className="ai-prompt-card">
              <div className="ai-prompt-head">
                <input
                  type="text"
                  value={p.name}
                  onChange={(e) => updatePrompt(p.id, { name: e.target.value })}
                  aria-label="Prompt name"
                />
                <button
                  type="button"
                  className="model-remove-btn"
                  onClick={() => setPrompts((list) => list.filter((x) => x.id !== p.id))}
                >
                  Remove
                </button>
              </div>
              <textarea
                value={p.instructions}
                onChange={(e) => updatePrompt(p.id, { instructions: e.target.value })}
                aria-label="Instructions"
              />
            </div>
          ))}
          <div className="language-slots-actions">
            <button
              type="button"
              className="add-source-btn"
              onClick={() =>
                setPrompts((list) => [...list, { id: crypto.randomUUID(), name: "New prompt", instructions: "" }])
              }
            >
              Add prompt
            </button>
            <button type="button" className="restore-defaults-btn" onClick={() => setPrompts(() => DEFAULT_AI_PROMPTS)}>
              Restore defaults
            </button>
          </div>
    </>
  );
}
