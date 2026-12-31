import { useState } from "react";
import { LiveTurns } from "./LiveTurns";
import { Blocked } from "./Blocked";
import type { Blocker } from "../blockers";
import { setLive, stopRecording, textKey, useRecorder, type LiveState } from "../recorder";
import { liveModelOf, type LanguageSlot } from "../types";
import { Menu } from "./Menu";
import { RuleShortcut } from "./RuleShortcut";
import { personName } from "../people";
import { useRecordings } from "../recordings/list";
import type { RuleItem } from "../rules";
import "./Session.css";

/** The recording in progress: Stop, the Transcribe while recording switch and each turn so far. */
export function LiveRecordingTab() {
  const rec = useRecorder();
  const recordings = useRecordings();
  const [blocker, setBlocker] = useState<Blocker | null>(null);
  const segments = [...rec.segments].sort((a, b) => a.start_ms - b.start_ms);

  async function switchLive(on: boolean) {
    setBlocker(null);
    const why = await setLive(on);
    if (why) setBlocker(why);
  }

  if (!rec.recording) return <p className="tab-message">Not recording.</p>;
  return (
    <div className="tab-page">
      <div className="session-head">
        <div className="session-head-row">
          <span className="recording-indicator">● Recording</span>
          <span className="session-title">{rec.live.on ? "Transcript so far" : "Who is speaking"}</span>
          <div className="session-head-actions">
            <label className="switch">
              <input type="checkbox" role="switch" checked={rec.live.on} onChange={(e) => switchLive(e.target.checked)} />
              Transcribe while recording
            </label>
            <button type="button" className="stop-btn" onClick={stopRecording}>
              Stop recording
            </button>
            {rec.place && (
              <Menu label="More" title="Choose which calls record and transcribe on their own">
                {(close) => (
                  <>
                    {placeItems(rec.place!, (id) => personName(id, recordings)).flatMap((item) => [
                      <RuleShortcut key={`r-${item.kind}`} settingKey="auto_record_rules" item={item} onDone={close} />,
                      <RuleShortcut key={`t-${item.kind}`} settingKey="auto_transcribe_rules" item={item} onDone={close} />,
                    ])}
                  </>
                )}
              </Menu>
            )}
          </div>
        </div>
        {rec.micSilenced && <p className="field-hint">You&apos;re muted in Discord, so your microphone isn&apos;t being recorded.</p>}
        <p className="field-hint">{liveHint(rec.live)}</p>
        {rec.live.on && rec.slot && <p className="field-hint">{qualityHint(rec.slot)}</p>}
        {blocker && <Blocked blocker={blocker} onClose={() => setBlocker(null)} />}
      </div>
      <div className="tab-scroll">
        <LiveTurns segments={segments} textOf={(seg) => rec.texts[textKey(seg)]} unsure={(seg) => rec.unsure[textKey(seg)]} transcribing={rec.live.on} />
      </div>
    </div>
  );
}

/** What the recording's place can be listed as: the person in a 1:1 call, else the channel and server. */
function placeItems(place: NonNullable<ReturnType<typeof useRecorder>["place"]>, nameOf: (id: string) => string): RuleItem[] {
  if (place.otherPerson) return [{ kind: "person", id: place.otherPerson, name: nameOf(place.otherPerson) }];
  const items: RuleItem[] = [];
  if (place.channelId) items.push({ kind: "channel", id: place.channelId, name: place.channelName || "this channel" });
  if (place.guildId) items.push({ kind: "server", id: place.guildId, name: place.guildName || "this server" });
  return items;
}

/** Why the text here can be rougher than after a full transcription, and what to do about it. */
function qualityHint(slot: LanguageSlot) {
  const live = liveModelOf(slot);
  if (live === slot.regularModel)
    return "This text is a first pass to follow along. You can transcribe the recording again after you stop.";
  return `This text comes from ${live}, a smaller and faster model that makes more mistakes. After you stop, transcribe the recording again to get a better transcript with ${slot.regularModel}.`;
}

/** What transcription is doing while recording, in one line. */
function liveHint(live: LiveState) {
  if (live.error) return `Transcription stopped: ${live.error}`;
  if (!live.on) return "Turn on Transcribe while recording to see text as people speak, or transcribe after you stop.";
  if (live.starting) return "Loading the model...";
  if (live.waiting === 0) return "Up to date.";
  const behind = live.behindMs >= 60_000 ? `${Math.round(live.behindMs / 60_000)} min` : `${Math.round(live.behindMs / 1000)} s`;
  return `${behind} behind, ${live.waiting} ${live.waiting === 1 ? "turn" : "turns"} waiting.`;
}
