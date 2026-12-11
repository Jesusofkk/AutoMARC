mod dialogs;
pub mod keyring;
mod security;
mod sidecar;

use tauri::{Manager, RunEvent, WebviewWindowBuilder};

pub fn run() -> tauri::Result<()> {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![
            dialogs::salvar_exportacao,
            keyring::chave_vlm_configurada
        ])
        .setup(|app| {
            let window = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or("Configuração da janela principal ausente.")?;
            let (sidecar, credentials) = sidecar::start(app.handle())?;
            WebviewWindowBuilder::from_config(app, window)?
                .initialization_script(credentials.initialization_script())
                .on_navigation(security::allows_navigation)
                .build()?;
            app.manage(sidecar);
            Ok(())
        })
        .build(tauri::generate_context!())?;

    app.run(|handle, event| {
        if matches!(event, RunEvent::Exit) {
            handle.state::<sidecar::Sidecar>().stop();
        }
    });
    Ok(())
}
