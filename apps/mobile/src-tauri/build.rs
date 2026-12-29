fn main() {
    // NDK r27 defaults to 4 KiB. This affects ELF PT_LOAD segments inside
    // each Rust library independently of ZIP alignment during APK signing.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    tauri_build::build()
}
