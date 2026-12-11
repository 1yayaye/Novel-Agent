mod secrets;
mod sidecar;

use std::sync::{Arc, Mutex};

use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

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
    let shutdown_slot: Arc<Mutex<Option<Arc<SidecarManager>>>> = Arc::new(Mutex::new(None));
    let setup_slot = Arc::clone(&shutdown_slot);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let sidecar = match SidecarManager::start_default() {
                Ok(manager) => Arc::new(manager),
                Err(err) => {
                    let message = format!(
                        "无法启动本地 Novel Agent Sidecar 服务：\n{err}\n\n请确认已安装 Node.js 且已构建 Sidecar（pnpm build）。"
                    );
                    eprintln!("[tauri] {message}");
                    app.dialog()
                        .message(message)
                        .title("Novel Agent 启动失败")
                        .kind(MessageDialogKind::Error)
                        .blocking_show();
                    return Err(Box::new(err));
                }
            };

            let bootstrap = sidecar.bootstrap();
            eprintln!(
                "[tauri] sidecar ready at {} (port {})",
                bootstrap.base_url, bootstrap.port
            );

            if let Ok(mut guard) = setup_slot.lock() {
                *guard = Some(Arc::clone(&sidecar));
            }
            app.manage(AppState {
                sidecar,
                secrets: SecretStore::default(),
            });
            Ok(())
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
            if let Ok(mut guard) = shutdown_slot.lock() {
                if let Some(manager) = guard.take() {
                    manager.shutdown();
                }
            }
        }
    });
}
