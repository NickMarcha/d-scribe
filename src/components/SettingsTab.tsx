import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { Settings } from "./Settings";
import { UpdateCheck, type Updater } from "./UpdateNotice";

/** Settings as a tab, until it gets its own window (phase 4). */
export function SettingsTab({ updater }: { updater: Updater }) {
  const [paths, setPaths] = useState<{ dir: string; log: string; version: string } | null>(null);
  useEffect(() => {
    (async () => {
      try {
        setPaths({
          dir: await invoke<string>("get_app_data_dir"),
          log: await invoke<string>("get_log_file_path"),
          version: await getVersion(),
        });
      } catch (e) {
        console.error("Failed to get paths:", e);
      }
    })();
  }, []);
  return (
    <div className="tab-scroll settings-tab">
      <Settings />
      {paths && (
        <p className="paths-hint">
          {paths.version && (
            <>
              Version {paths.version} <UpdateCheck updater={updater} />
              <br />
            </>
          )}
          Data folder: <code>{paths.dir}</code>
          <br />
          Log file: <code>{paths.log}</code>
        </p>
      )}
    </div>
  );
}
