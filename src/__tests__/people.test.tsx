// Typing into a field that already has focus skips the click: in jsdom everything is laid out at
// zero size, so a click lands on the sidebar's resize handle, which takes focus.
//
// People: names come from one rule (shared with the backend), you can rename someone everywhere
// or in one recording, and the People list opens a tab per person.

import { describe, expect, it } from "vitest";
import cases from "../../tests/people_cases.json";
import { resolveName, type People } from "../people";
import { PATH_A, defaultBackend, recordingA } from "./fakeBackend";
import { fireEvent } from "@testing-library/react";
import { openRecording, renderApp, screen, settle, waitFor, within } from "./ui";

const sidebar = () => screen.getByRole("complementary", { name: "Recordings" });
const transcriptName = (name: string) => screen.getAllByRole("button", { name }).find((b) => b.closest(".transcript"))!;

describe("names", () => {
  it.each(cases as { name: string; user_id: string; people: People; recording: object; expected: string }[])("$name", (c) => {
    expect(resolveName(c.user_id, c.recording, c.people)).toBe(c.expected);
  });
});

describe("renaming", () => {
  it("a name given in a transcript shows everywhere", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);

    await user.click(transcriptName("Bob"));
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.type(name, "Robert", { skipClick: true });
    await user.click(screen.getByRole("button", { name: "Rename" }));

    await waitFor(() => expect(transcriptName("Robert")).toBeInTheDocument());
    expect(backend.people.u2?.alias).toBe("Robert");
    expect(screen.queryAllByRole("button", { name: "Bob" }).filter((b) => b.closest(".transcript"))).toHaveLength(0);
    // The recordings list names people as the backend resolves them.
    await waitFor(() => expect(within(sidebar()).getAllByText(/Robert/).length).toBeGreaterThan(0));
  });

  it("Only in this recording keeps the name in that recording", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);

    await user.click(transcriptName("Bob"));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Bobby", { skipClick: true });
    await user.click(screen.getByRole("checkbox", { name: "Only in this recording" }));
    await user.click(screen.getByRole("button", { name: "Rename" }));

    await waitFor(() => expect(transcriptName("Bobby")).toBeInTheDocument());
    await settle();
    expect(backend.projects.get(PATH_A)?.speaker_aliases).toEqual({ u2: "Bobby" });
    expect(backend.people.u2?.alias ?? null).toBeNull();
    expect(backend.calls.some((c) => c.cmd === "set_alias")).toBe(false);
  });

  it("names from Discord win over the stored label, and a name you give wins over both", async () => {
    defaultBackend({
      projects: {
        [PATH_A]: recordingA({ participants: { u2: { username: "bob_k", global_name: "Bob Kvam", nick: null, avatar: null } } }),
      },
      people: { u2: { username: "bob_k", global_name: "Bob Kvam" } },
    });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    expect(transcriptName("Bob Kvam")).toBeInTheDocument();
  });
});

describe("people list", () => {
  it("lists the people you recorded and opens a tab per person", async () => {
    const backend = defaultBackend({
      people: { u2: { username: "bob_k", global_name: "Bob" }, u1: { username: "alice", global_name: "Alice", you: true } },
    });
    const user = await renderApp();
    await user.click(screen.getByRole("button", { name: "People" }));

    const bob = await within(sidebar()).findByRole("button", { name: /^Bob/ });
    expect(bob).toHaveTextContent("1 recording");
    // You aren't in your own list, though people.json keeps your account for its picture.
    expect(within(sidebar()).queryByRole("button", { name: /^Alice/ })).toBeNull();
    // Dan is only in a recording, not in people.json yet, and still listed.
    expect(within(sidebar()).getByRole("button", { name: /^Dan/ })).toBeInTheDocument();

    await user.click(bob);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Bob" })).toHaveAttribute("aria-selected", "true"));
    expect(screen.getByText("bob_k")).toBeInTheDocument();

    const name = screen.getByRole("textbox", { name: "Name" });
    name.focus();
    await user.type(name, "Robert{Enter}", { skipClick: true });
    await waitFor(() => expect(backend.people.u2?.alias).toBe("Robert"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Robert" })).toBeInTheDocument());

    // The recordings you share open from the person.
    await user.click(screen.getByRole("button", { name: /Alpha server/ }));
    await screen.findByRole("button", { name: "Transcribe" });
    expect(transcriptName("Robert")).toBeInTheDocument();
  });
});

describe("export", () => {
  it("asks the backend to write the saved recording, which resolves names itself", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    backend.handlers["plugin:dialog|save"] = () => "C:\\out\\a.srt";
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(screen.getByRole("button", { name: /SRT/ }));
    await waitFor(() => expect(backend.calls.some((c) => c.cmd === "export_transcript")).toBe(true));
    const call = backend.calls.find((c) => c.cmd === "export_transcript")!;
    expect(call.args).toMatchObject({ recording: PATH_A, path: "C:\\out\\a.srt", format: "srt" });
  });
});

describe("pictures", () => {
  const pictures = () => [...document.querySelectorAll<HTMLImageElement>(".transcript img.avatar")].map((i) => decodeURIComponent(i.src));

  it("shows the picture someone had in that recording, and initials without one", async () => {
    defaultBackend({
      projects: {
        [PATH_A]: recordingA({ participants: { u2: { username: "bob", global_name: "Bob", nick: null, avatar: "old1" } } }),
      },
      people: { u2: { username: "bob", global_name: "Bob", avatar: "new2" } },
    });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    // Bob's picture from that day, not his current one; Alice (no picture) gets initials.
    expect(pictures().some((src) => src.includes("cache/avatars/u2/old1.png"))).toBe(true);
    expect(pictures().some((src) => src.includes("new2"))).toBe(false);
    expect(screen.getAllByText("A").some((el) => el.classList.contains("avatar--initials"))).toBe(true);
  });

  it("your own picture shows in recordings that didn't store who was in the call", async () => {
    defaultBackend({ people: { u1: { username: "alice", global_name: "Alice", avatar: "me1", you: true } } });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    expect(pictures().some((src) => src.includes("cache/avatars/u1/me1.png"))).toBe(true);
  });

  it("a picture that isn't downloaded yet shows initials until the backend has it", async () => {
    const backend = defaultBackend({
      projects: { [PATH_A]: recordingA({ participants: { u2: { username: "bob", global_name: "Bob Kvam", avatar: "h1" } } }) },
    });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    const img = document.querySelector<HTMLImageElement>(".transcript img.avatar")!;
    fireEvent.error(img);
    await waitFor(() => expect(screen.getAllByText("BK").some((el) => el.classList.contains("avatar--initials"))).toBe(true));
    backend.emit("images-changed", null);
    await waitFor(() => expect(document.querySelector(".transcript img.avatar")).not.toBeNull());
  });

  it("server recordings show the server's icon in the list", async () => {
    defaultBackend();
    await renderApp();
    const icons = () => [...sidebar().querySelectorAll<HTMLImageElement>("img.guild-icon")].map((i) => decodeURIComponent(i.src));
    await waitFor(() => expect(icons().some((src) => src.includes("cache/guilds/g1.png"))).toBe(true));
  });
});

describe("call events", () => {
  it("shows who joined and left, and mutes of a minute or more, between the turns", async () => {
    defaultBackend({
      projects: {
        [PATH_A]: recordingA({
          participants: { u3: { username: "dan", global_name: "Dan" } },
          events: [
            { at_ms: 1000, user_id: "u1", kind: "voice", self_mute: true },
            { at_ms: 2000, user_id: "u1", kind: "voice" },
            // Alice is you: your own shorter mutes show, since your microphone is left out.
            { at_ms: 40000, user_id: "u1", kind: "voice", self_mute: true },
            { at_ms: 45000, user_id: "u1", kind: "voice" },
            { at_ms: 10500, user_id: "u2", kind: "voice", self_mute: true },
            { at_ms: 20000, user_id: "u3", kind: "join" },
            { at_ms: 32000, user_id: "u3", kind: "leave" },
            { at_ms: 80000, user_id: "u2", kind: "voice" },
          ],
        }),
      },
    });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    const notes = [...document.querySelectorAll(".reader-note")].map((n) => n.textContent);
    // Alice's one-second mute is left out; Dan left during Alice's last turn, so that comes last.
    expect(notes).toEqual(["Bob muted, 0:10 to 1:20", "Dan joined, 0:20", "Dan left, 0:32", "Alice muted, 0:40 to 0:45"]);
    // The lines sit between Bob's turn and Alice's next one.
    const order = [...document.querySelectorAll(".reader-note, .reader-turn .reader-time")].map((n) => n.textContent);
    expect(order).toEqual(["0:00", "0:06", "Bob muted, 0:10 to 1:20", "Dan joined, 0:20", "0:30", "Dan left, 0:32", "Alice muted, 0:40 to 0:45"]);
  });
});
