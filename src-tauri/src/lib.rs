#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Abre enlaces de créditos/licencias en el navegador del sistema.
        .plugin(tauri_plugin_opener::init())
        // Recuerda tamaño, posición y estado maximizado entre sesiones.
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            // En macOS, menú estándar (Acerca de, Edición, Cmd+Q…).
            #[cfg(target_os = "macos")]
            app.set_menu(tauri::menu::Menu::default(app.handle())?)?;
            let _ = app;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error al iniciar la aplicación");
}
