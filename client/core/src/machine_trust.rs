use crate::protocol::{discovery_probe, server_origin};

#[derive(Debug, PartialEq, Eq)]
pub struct Approval {
    pub origin: String,
    pub tenant_id: String,
}

impl Approval {
    pub fn parse(value: &str) -> Option<Self> {
        let (origin, tenant_id) = value.split_once('|')?;
        let url = discovery_probe(origin).ok()?;
        if url.scheme() != "https"
            || tenant_id.is_empty() || tenant_id.len() > 128
            || !tenant_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return None;
        }
        Some(Self { origin: server_origin(&url), tenant_id: tenant_id.to_owned() })
    }

    pub fn matches_origin(&self, origin: &str) -> bool {
        discovery_probe(origin).is_ok_and(|url| server_origin(&url) == self.origin)
    }
}

#[cfg(windows)]
pub mod registry {
    use super::Approval;
    use windows_sys::Win32::System::Registry::{
        HKEY_LOCAL_MACHINE, RRF_RT_REG_QWORD, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY,
        RegGetValueW,
    };

    pub const PATH: &str = r"SOFTWARE\BetterCorp\BetterFrame\TrustedCAs";

    pub fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    pub fn approval() -> Option<Approval> {
        let mut data = [0u16; 512];
        let mut bytes = std::mem::size_of_val(&data) as u32;
        let result = unsafe {
            RegGetValueW(HKEY_LOCAL_MACHINE, wide(PATH).as_ptr(), wide("Coordinator").as_ptr(),
                RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, std::ptr::null_mut(),
                data.as_mut_ptr().cast(), &mut bytes)
        };
        if result != 0 { return None; }
        let length = data.iter().position(|&word| word == 0)?;
        Approval::parse(&String::from_utf16(&data[..length]).ok()?)
    }

    pub fn generation() -> u64 {
        let mut data = 0u64;
        let mut bytes = std::mem::size_of_val(&data) as u32;
        let result = unsafe {
            RegGetValueW(HKEY_LOCAL_MACHINE, wide(PATH).as_ptr(), wide("Generation").as_ptr(),
                RRF_RT_REG_QWORD | RRF_SUBKEY_WOW6464KEY, std::ptr::null_mut(),
                (&mut data as *mut u64).cast(), &mut bytes)
        };
        if result == 0 { data } else { 0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_specific_https_origin_and_tenant_can_be_approved() {
        let approval = Approval::parse("https://BF.example:443/|tenant-123").unwrap();
        assert_eq!(approval.tenant_id, "tenant-123");
        assert!(approval.matches_origin("https://bf.example"));
        for origin in ["http://bf.example", "https://bf.example:8443", "https://bf.example.invalid",
            "https://bf.example/path", "https://bf.example@other.example"] {
            assert!(!approval.matches_origin(origin), "{origin}");
        }
        assert!(Approval::parse("http://localhost|tenant-123").is_none());
        assert!(Approval::parse("https://bf.example|").is_none());
    }
}
