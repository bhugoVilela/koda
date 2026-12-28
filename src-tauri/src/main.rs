// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Started as `koda` (through the link Settings installs), it's the CLI.
    if let Some(code) = koda_plans::cli::run_if_invoked() {
        std::process::exit(if code == std::process::ExitCode::SUCCESS {
            0
        } else {
            1
        });
    }
    review_assistant_lib::run()
}
