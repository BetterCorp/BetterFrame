fn main() {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        println!("cargo:rerun-if-changed=src/native_hostname_resolver.c");
        let gio = pkg_config::probe_library("gio-2.0").expect("GIO development files for content routing");
        cc::Build::new().includes(gio.include_paths).file("src/native_hostname_resolver.c").compile("bf_native_hostnames");
    }

    #[cfg(target_os = "windows")]
    winresource::WindowsResource::new()
        .set_icon("wix/betterframe.ico")
        .compile()
        .expect("embed BetterFrame Windows icon");
}
