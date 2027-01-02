import { useState } from "react";
import { DEFAULT_LANGUAGE_SLOTS, type LanguageSlot } from "../types";
import { useModels, type RegistryModel } from "./models";

/** A model for each language, a smaller one while recording, and English turns. */
export function LanguageSettings() {
  const m = useModels();
  const { registry, slots, ready, installed } = m;
  const [addPreset, setAddPreset] = useState("");

  function update(slotId: string, changes: Partial<LanguageSlot>) {
    m.setSlots(slots.map((s) => (s.id === slotId ? { ...s, ...changes } : s)));
  }

  function add(slot: LanguageSlot) {
    m.setSlots([...slots, slots.some((s) => s.id === slot.id) ? { ...slot, id: `${slot.id}_${Date.now()}` } : slot]);
  }

  /**
   * Options for a model picker: the ready models, plus the current model when it isn't ready, so a
   * missing model shows as missing instead of being swapped for another.
   */
  function options(current: string | undefined, models: RegistryModel[]) {
    const missing = current && !models.some((r) => r.id === current) ? current : null;
    return (
      <>
        {missing && (
          <option value={missing}>
            {missing} (
            {installed === null ? "checking" : registry.some((r) => r.id === missing && r.type === "integrated") ? "not downloaded" : "not available"})
          </option>
        )}
        {models.map((r) => (
          <option key={r.id} value={r.id}>
            {m.label(r)}
          </option>
        ))}
      </>
    );
  }

  return (
    <>
      <p className="field-hint">
        Pick a model for each language. While recording, the same model is used unless you pick a smaller, faster one
        there. Only downloaded models and remote models with a host are listed. English turns is for groups that switch
        between a language and English: each turn is first checked with that model, and turns it hears as English keep
        its text. Use large-v3 with NB-Whisper, since NB-Whisper writes English speech as Norwegian. For Norwegian,
        nb-whisper-large-verbatim writes what people say word for word; nb-whisper-large shortens and leaves words out.
      </p>
      {ready.length === 0 && (
        <p className="field-hint" style={{ color: "var(--danger)" }}>
          No models are ready. Add or download one under Models.
        </p>
      )}
      <div className="language-slots-table-wrap">
        <table className="language-slots-table">
          <thead>
            <tr>
              <th>Language</th>
              <th>Model</th>
              <th>While recording</th>
              <th>English turns</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {slots.map((slot) => (
              <tr key={slot.id}>
                <td>{slot.label}</td>
                <td>
                  <select
                    aria-label={`Model for ${slot.label}`}
                    value={slot.regularModel}
                    onChange={(e) => update(slot.id, { regularModel: e.target.value })}
                  >
                    {options(slot.regularModel, ready)}
                    {ready.length === 0 && !slot.regularModel && <option value="">Select model</option>}
                  </select>
                </td>
                <td>
                  <select
                    aria-label={`Model for ${slot.label} while recording`}
                    value={slot.liveModel ?? ""}
                    onChange={(e) => update(slot.id, { liveModel: e.target.value || undefined })}
                  >
                    <option value="">Same model</option>
                    {options(slot.liveModel, ready)}
                  </select>
                </td>
                <td>
                  {slot.languageCode !== "en" && (
                    <select
                      aria-label={`English turns for ${slot.label}`}
                      value={slot.englishModel ?? ""}
                      onChange={(e) => update(slot.id, { englishModel: e.target.value || undefined })}
                    >
                      <option value="">Off</option>
                      {options(slot.englishModel, ready.filter((r) => r.type === "integrated"))}
                    </select>
                  )}
                </td>
                <td>
                  <button
                    type="button"
                    className="remove-slot-btn"
                    onClick={() => m.setSlots(slots.filter((s) => s.id !== slot.id))}
                    title="Remove language"
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="language-slots-actions">
        <select value={addPreset} onChange={(e) => setAddPreset(e.target.value)} aria-label="Language to add">
          <option value="">Add language...</option>
          <option value="no">Norwegian</option>
        </select>
        <button
          type="button"
          onClick={() => {
            if (addPreset !== "no") return;
            const nbModels = ready.filter((r) => r.id.startsWith("nb-whisper-"));
            const nb = nbModels.find((r) => r.id === "nb-whisper-large-verbatim") ?? nbModels[0];
            const english = ready.find((r) => r.id === "large-v3" || r.id === "large-v3-turbo");
            add({
              id: "no",
              label: "Norwegian",
              languageCode: "no",
              regularModel: nb?.id || ready[0]?.id || "nb-whisper-base",
              englishModel: english?.id,
            });
            setAddPreset("");
          }}
          disabled={!addPreset || ready.length === 0}
        >
          Add
        </button>
        <button type="button" className="restore-defaults-btn" onClick={() => m.setSlots([...DEFAULT_LANGUAGE_SLOTS])}>
          Restore defaults
        </button>
      </div>
    </>
  );
}
