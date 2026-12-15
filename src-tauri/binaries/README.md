# Sidecar placeholders

Tauri's `bundle.externalBin` (`src-tauri/tauri.conf.json`) requires the
`friday-notifier-<target-triple>` files to exist during every `cargo`/`tauri`
build (including `cargo check --lib` and mobile builds). These tiny placeholders
are overwritten by the built Rust binary in `.github/workflows/release.yml`
before the Tauri bundle step. For local desktop bundles build the real sidecar
first and copy it over the matching placeholder:

```bash
cargo build --release --manifest-path crates/friday-notifier/Cargo.toml
cp crates/friday-notifier/target/release/friday-notifier \
   src-tauri/binaries/friday-notifier-<target-triple>
```

See `docs/NOTIFIER.md`.
