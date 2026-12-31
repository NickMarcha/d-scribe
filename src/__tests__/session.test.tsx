// Long jobs started from an open recording (transcription, re-transcription, AI prompts) must
// land on the recording they were started on, whatever the user does in the meantime.

import { fireEvent } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  defaultBackend,
  PATH_A,
  PATH_B,
  recordingA,
  recordingB,
  recordingC,
  recordingPath,
  textsFor,
  type PendingCall,
} from "./fakeBackend";
import {
  act,
  backToList,
  clickIfPossible,
  clickTranscribe,
  openRecording,
  renderApp,
  screen,
  settle,
  showTranscriptTab,
  waitFor,
} from "./ui";

const NEW_TEXTS = ["Hello from Alice.", "Bob replies here.", "Alice again later."];

type Key = { start_ms: number; end_ms: number };
type TranscribeCall = PendingCall<unknown> & { args: { path: string; segment?: Key } };
let backend: ReturnType<typeof defaultBackend>;

/** The backend finishes a transcription of A: texts for A's segments, by time. */
async function finishTranscription(call: TranscribeCall, texts: string[]) {
  await act(async () => backend.completeTranscription(call, textsFor(recordingA().segments, texts)));
}

/** The backend finishes re-transcribing the one segment it was asked for. */
async function finishSegment(call: TranscribeCall, text: string) {
  await act(async () => backend.completeTranscription(call, [{ ...call.args.segment!, text }]));
}

async function startTranscribingA() {
  backend = defaultBackend();
  const user = await renderApp();
  await openRecording(user, /Alpha server/);
  await clickTranscribe(user);
  const call = (await backend.nextCall("transcribe_recording")) as TranscribeCall;
  expect(call.args.path).toBe(PATH_A);
  return { backend, user, call };
}

describe("transcription", () => {
  it("transcription result goes to the recording it was started on", async () => {
    const { backend, user, call } = await startTranscribingA();
    const originalB = backend.project(PATH_B);

    await backToList(user);
    await openRecording(user, /Beta server/);
    await finishTranscription(call, NEW_TEXTS);
    await settle();

    // B is untouched, on disk and on screen.
    expect(backend.project(PATH_B)).toEqual(originalB);
    for (const text of NEW_TEXTS) expect(screen.queryByText(text, { exact: false })).toBeNull();
    // A got the texts.
    await waitFor(() => expect(backend.project(PATH_A)?.transcript_texts).toEqual(NEW_TEXTS));
    expect(backend.project(PATH_A)?.segments).toEqual(recordingA().segments);
  });

  it("a recording transcribed while recording suggests a full transcription, until it has one", async () => {
    backend = defaultBackend({ projects: { [PATH_A]: recordingA({ live_model: "base.en" }) } });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    expect(screen.getByText(/Transcribed while recording with base.en/)).toHaveTextContent("medium.en");

    await user.click(screen.getByRole("button", { name: "Transcribe again" }));
    const call = (await backend.nextCall("transcribe_recording")) as TranscribeCall;
    await finishTranscription(call, NEW_TEXTS);
    await settle();

    await waitFor(() => expect(backend.project(PATH_A)?.live_model ?? null).toBeNull());
    expect(screen.queryByText(/Transcribed while recording/)).toBeNull();
  });

  it("transcription result isn't lost when you leave the recording", async () => {
    const { backend, user, call } = await startTranscribingA();

    await backToList(user);
    await finishTranscription(call, NEW_TEXTS);
    await settle();

    await waitFor(() => expect(backend.project(PATH_A)?.transcript_texts).toEqual(NEW_TEXTS));
  });

  it("edits made during transcription survive", async () => {
    const { backend, user, call } = await startTranscribingA();

    // Give the first turn (Alice) to Bob while the transcription runs.
    await showTranscriptTab(user, "Edit");
    const firstSpeaker = screen.getAllByDisplayValue("Alice")[0];
    await user.selectOptions(firstSpeaker, "Bob");
    await finishTranscription(call, NEW_TEXTS);
    await settle();

    await waitFor(() => expect(backend.project(PATH_A)?.transcript_texts).toEqual(NEW_TEXTS));
    const saved = backend.project(PATH_A)!;
    expect(saved.segments[0]).toMatchObject({ user_id: "u2", speaker_name: "Bob" });
    expect(saved.segments.slice(1)).toEqual(recordingA().segments.slice(1));
  });

  it("recording started during transcription doesn't receive the result", async () => {
    const { backend, user, call } = await startTranscribingA();
    const c = recordingC();
    const pathC = recordingPath(c.session_id);
    backend.nextRecording = c;

    await backToList(user);
    await user.click(screen.getByRole("button", { name: "Start recording" }));
    await user.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(backend.project(pathC)).toBeDefined());

    await finishTranscription(call, NEW_TEXTS);
    await settle();

    const savedC = backend.project(pathC)!;
    expect(savedC.segments).toEqual(c.segments);
    expect(savedC.transcript_texts).toEqual(c.transcript_texts);
    for (const state of backend.savesTo(pathC)) {
      expect(state.segments).toEqual(c.segments);
      expect(state.transcript_texts.some((t) => NEW_TEXTS.includes(t))).toBe(false);
    }
  });

  it("marks a text the model wasn't sure of until you correct it, and Undo brings the mark back", async () => {
    const { backend, user, call } = await startTranscribingA();
    const texts = textsFor(recordingA().segments, NEW_TEXTS);
    texts[1].unsure = true;
    await act(async () => backend.completeTranscription(call, texts));
    expect(await screen.findAllByText("may be wrong")).toHaveLength(1);

    await showTranscriptTab(user, "Edit");
    expect(screen.getAllByText("may be wrong")).toHaveLength(1);
    fireEvent.change(screen.getByDisplayValue(NEW_TEXTS[1]), { target: { value: "Bob really replied." } });
    expect(screen.queryByText("may be wrong")).not.toBeInTheDocument();
    await waitFor(() => expect(backend.project(PATH_A)?.segments[1].unsure).toBeUndefined(), { timeout: 3000 });

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getAllByText("may be wrong")).toHaveLength(1);
  });

  it("no second whisper run while a full transcription is running", async () => {
    const { backend, user } = await startTranscribingA();

    await showTranscriptTab(user, "Edit");
    const retranscribe = screen.queryAllByRole("button", { name: "Re-transcribe" })[0];
    await clickIfPossible(user, retranscribe);
    await settle(300);

    expect(backend.callsTo("transcribe_recording")).toHaveLength(1);
    expect(backend.callsTo("transcribe_segment")).toHaveLength(0);
  });
});

describe("re-transcribing one segment", () => {
  async function startSegment(index: number) {
    backend = defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    await showTranscriptTab(user, "Edit");
    await user.click(screen.getAllByRole("button", { name: "Re-transcribe" })[index]);
    const call = (await backend.nextCall("transcribe_segment")) as TranscribeCall;
    const { start_ms, end_ms } = recordingA().segments[index];
    expect(call.args.segment).toEqual({ start_ms, end_ms });
    return { backend, user, call };
  }

  it("re-transcribing one segment updates that segment, not another recording", async () => {
    const { backend, user, call } = await startSegment(1);
    const originalB = backend.project(PATH_B);

    await backToList(user);
    await openRecording(user, /Beta server/);
    await finishSegment(call, "Fresh Bob text.");
    await settle();

    expect(backend.project(PATH_B)).toEqual(originalB);
    expect(screen.queryByText("Fresh Bob text.", { exact: false })).toBeNull();
    await waitFor(() => expect(backend.project(PATH_A)?.transcript_texts[1]).toBe("Fresh Bob text."));
  });

  it("re-transcribing one segment updates that segment after a merge above it", async () => {
    // Segment 2 starts at 30 s. Merging 0 and 1 while it runs moves it to index 1.
    const { backend, user, call } = await startSegment(2);

    const merged = await clickIfPossible(user, screen.getAllByRole("button", { name: "Merge down" })[0]);
    await finishSegment(call, "Fresh third turn.");
    await settle();

    await waitFor(() => expect(backend.project(PATH_A)?.transcript_texts).toContain("Fresh third turn."));
    const saved = backend.project(PATH_A)!;
    expect(saved.segments).toHaveLength(merged ? 2 : 3);
    saved.segments.forEach((seg, i) => {
      if (seg.start_ms === 30000) expect(saved.transcript_texts[i]).toBe("Fresh third turn.");
      else expect(saved.transcript_texts[i] ?? "").not.toContain("Fresh third turn.");
    });
  });
});

describe("AI prompts", () => {
  const TRANSCRIBED_A = recordingA({ transcript_texts: NEW_TEXTS });

  async function runPromptOnA() {
    backend = defaultBackend({
      projects: { [PATH_A]: TRANSCRIBED_A, [PATH_B]: recordingB() },
    });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    await showTranscriptTab(user, "AI");
    const run = await screen.findByRole("button", { name: "Run" });
    await waitFor(() => expect(run).toBeEnabled());
    await user.click(run);
    const call = await backend.nextCall<string>("run_ai_command");
    expect(call.args.input).toContain("Bob replies here.");
    return { backend, user, call };
  }

  it("AI prompt output is saved to the recording it ran on", async () => {
    const { backend, user, call } = await runPromptOnA();
    const originalB = backend.project(PATH_B);

    await backToList(user);
    await openRecording(user, /Beta server/);
    await act(async () => call.resolve("AI SUMMARY OUTPUT"));
    await settle();

    expect(backend.project(PATH_B)).toEqual(originalB);
    expect(screen.queryByText("AI SUMMARY OUTPUT")).toBeNull();
    await waitFor(() =>
      expect(backend.project(PATH_A)?.ai_outputs?.map((o) => o.output)).toEqual(["AI SUMMARY OUTPUT"]),
    );
  });

  it("the same AI prompt can't be started twice by switching tabs while it runs", async () => {
    const { backend, user } = await runPromptOnA();

    await showTranscriptTab(user, "Read");
    await showTranscriptTab(user, "AI");
    const again = screen.queryByRole("button", { name: /^(Run|Running\.\.\.)$/ });
    await clickIfPossible(user, again);
    await settle(300);

    expect(backend.callsTo("run_ai_command")).toHaveLength(1);
  });
});

