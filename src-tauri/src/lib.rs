mod secrets;
mod sidecar;

use std::sync::Arc;

use tauri_plugin_dialog::DialogExt;

use crate::secrets::SecretStore;
use crate::sidecar::{SidecarBootstrap, SidecarManager};

struct AppState {
    sidecar: Arc<SidecarManager>,
    secrets: SecretStore,
}

#[tauri::command]
fn get_sidecar_bootstrap(state: tauri::State<'_, AppState>) -> SidecarBootstrap {
    state.sidecar.bootstrap()
}

#[tauri::command]
async fn pick_project_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .blocking_pick_folder()
            .map(|file_path| {
                file_path
                    .into_path()
                    .map(|p| p.to_string_lossy().into_owned())
                    .map_err(|e| e.to_string())
            })
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn secret_set(
    state: tauri::State<'_, AppState>,
    key: String,
    value: String,
) -> Result<(), String> {
    state
        .secrets
        .set(&key, &value)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn secret_get(
    state: tauri::State<'_, AppState>,
    key: String,
) -> Result<Option<String>, String> {
    state.secrets.get(&key).map_err(|e| e.to_string())
}

#[tauri::command]
fn secret_delete(state: tauri::State<'_, AppState>, key: String) -> Result<(), String> {
    state.secrets.delete(&key).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sidecar = Arc::new(
        SidecarManager::start_default().expect("failed to start Novel Agent sidecar"),
    );
    let bootstrap = sidecar.bootstrap();
    eprintln!(
        "[tauri] sidecar ready at {} (port {})",
        bootstrap.base_url, bootstrap.port
    );
    let shutdown_handle = Arc::clone(&sidecar);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            sidecar,
            secrets: SecretStore::default(),
        })
        .invoke_handler(tauri::generate_handler![
            get_sidecar_bootstrap,
            pick_project_folder,
            secret_set,
            secret_get,
            secret_delete,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Novel Agent application");

    app.run(move |_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            shutdown_handle.shutdown();
        }
    });
}
