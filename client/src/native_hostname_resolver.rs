use betterframe_client_core::hostname_policy::HostnameRoutes;
use std::ffi::{CString, c_char, c_int};

unsafe extern "C" {
    fn betterframe_hostnames_replace(
        names: *const *const c_char,
        values: *const *const c_char,
        count: usize,
    ) -> c_int;
}

pub(crate) fn apply(routes: &HostnameRoutes) -> Result<(), &'static str> {
    let names: Vec<_> = routes.hostnames().collect();
    let values: Vec<_> = names.iter().map(|name| routes.destination(name).unwrap()).collect();
    let names: Vec<_> = names.into_iter().map(CString::new).collect::<Result<_, _>>()
        .map_err(|_| "Invalid native hostname")?;
    let values: Vec<_> = values.into_iter().map(CString::new).collect::<Result<_, _>>()
        .map_err(|_| "Invalid native destination")?;
    let name_ptrs: Vec<_> = names.iter().map(|name| name.as_ptr()).collect();
    let value_ptrs: Vec<_> = values.iter().map(|value| value.as_ptr()).collect();
    // The resolver copies the names and addresses before returning.
    if unsafe { betterframe_hostnames_replace(name_ptrs.as_ptr(), value_ptrs.as_ptr(), names.len()) } == 1 {
        Ok(())
    } else {
        Err("The installed GIO resolver does not support hostname overrides")
    }
}
