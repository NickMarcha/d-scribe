// After d-scribe moves to a newer whisper.cpp, the engines you had are downloaded again.

import { describe, expect, it } from "vitest";
import { defaultBackend } from "./fakeBackend";
import { act, goToTab, openManageModels, renderApp, screen, settle, waitFor } from "./ui";

const outdatedBackend = () => defaultBackend({ engine: { cpu: false, nvidia: true, active: "cuda", outdated: ["cpu", "cuda"] } });

describe("engine updates", () => {
  it("downloads the engine in use first, then the others, with progress", async () => {
    const backend = outdatedBackend();
    await renderApp();
    const cuda = await backend.nextCall("download_engine_command");
    expect(cuda.args.kind).toBe("cuda");
    expect(backend.callsTo("download_engine_command")).toHaveLength(1);
    backend.emit("engine-download-progress", { kind: "cuda", bytesDownloaded: 65 * 1024 ** 2, totalBytes: 650 * 1024 ** 2 });
    expect(await screen.findByText("Downloading the NVIDIA GPU engine")).toBeInTheDocument();
    expect(await screen.findByText(/65 MB of 650 MB/)).toBeInTheDocument();

    backend.engine = { ...backend.engine, cuda: true, outdated: ["cpu"] };
    await act(async () => cuda.resolve(null));
    await waitFor(() => expect(backend.callsTo("download_engine_command").map((c) => c.args.kind)).toEqual(["cuda", "cpu"]));
  });

  it("downloads nothing when the engines are current", async () => {
    const backend = defaultBackend();
    await renderApp();
    await settle(300);
    expect(backend.callsTo("download_engine_command")).toHaveLength(0);
  });

  it("a failed update is shown, doesn't stop the others, and can be tried again or removed in Settings", async () => {
    const backend = outdatedBackend();
    const user = await renderApp();
    const cuda = await backend.nextCall("download_engine_command");
    await act(async () => cuda.reject("no connection"));
    expect(await screen.findByText("Could not update the NVIDIA GPU engine: no connection")).toBeInTheDocument();
    await waitFor(() => expect(backend.callsTo("download_engine_command")).toHaveLength(2));
    backend.engine = { ...backend.engine, cpu: true, outdated: ["cuda"] };
    await act(async () => backend.pendingCalls("download_engine_command")[0].resolve(null));

    await goToTab(user, "Settings");
    await openManageModels(user);
    expect(await screen.findByText(/The NVIDIA GPU engine needs an update for this version of d-scribe/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove NVIDIA GPU engine" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /Update NVIDIA GPU engine/ }));
    await waitFor(() => expect(backend.callsTo("download_engine_command")).toHaveLength(3));
    backend.engine = { ...backend.engine, cuda: true, outdated: [] };
    await act(async () => backend.pendingCalls("download_engine_command")[0].resolve(null));
    expect(await screen.findByText(/In use: NVIDIA GPU\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Update NVIDIA GPU engine/ })).not.toBeInTheDocument();
  });
});
