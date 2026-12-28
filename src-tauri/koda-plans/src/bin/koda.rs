//! The `koda` CLI on its own, for development (`cargo run -p koda-plans -- …`).
//! The installed one is the app's binary, started as `koda`; see `cli.rs`.

fn main() -> std::process::ExitCode {
    koda_plans::cli::main()
}
