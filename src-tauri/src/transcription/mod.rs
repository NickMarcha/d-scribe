//! Pluggable transcription backends.

mod backend;
mod download;
mod engine;
mod model_download;
mod remote_api;
mod wav_extract;

pub use model_download::{
    download_model_with_progress, list_installed_model_names, resolve_model_path,
};
pub use remote_api::{list_models, transcribe_via_api, RemoteTranscriptionConfig};
pub use wav_extract::extract_segment;
pub use engine::{
    Inference,
    chosen_engine, device_index, download_engine, engine_dir, gpu_devices, gpu_drivers, is_installed, is_outdated, remove_engine,
    remove_old_engines, stop_servers, Engine,
    EngineKind, INSTALL_HINT, GpuDevice, WhisperServer,
};
