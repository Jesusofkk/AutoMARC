#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Err(error) = marc_scanner_desktop::run() {
        eprintln!("Falha ao iniciar o MARC Scanner: {error}");
        std::process::exit(1);
    }
}
