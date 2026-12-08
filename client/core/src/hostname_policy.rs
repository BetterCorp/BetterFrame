use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::net::IpAddr;
use url::Host;

pub const MAX_HOSTNAME_RULES: usize = 128;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct HostnamePolicy {
    pub revision: String,
    pub rules: Vec<HostnameRule>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct HostnameRule {
    pub hostname: String,
    pub kind: HostnameRuleKind,
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostnameRuleKind {
    Ip,
    Alias,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct HostnameRoutes(BTreeMap<String, String>);

impl HostnamePolicy {
    pub fn routes(&self) -> Result<HostnameRoutes, &'static str> {
        if self.revision.len() != 64 || !self.revision.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid hostname policy revision");
        }
        if self.rules.len() > MAX_HOSTNAME_RULES {
            return Err("Too many hostname rules");
        }

        let mut routes = BTreeMap::new();
        for rule in &self.rules {
            let hostname = normalized_hostname(&rule.hostname).ok_or("Invalid source hostname")?;
            let destination = match rule.kind {
                HostnameRuleKind::Ip => rule
                    .value
                    .parse::<IpAddr>()
                    .map_err(|_| "Invalid destination address")?
                    .to_string(),
                HostnameRuleKind::Alias => normalized_hostname(&rule.value).ok_or("Invalid alias")?,
            };
            if routes.insert(hostname, destination).is_some() {
                return Err("Duplicate source hostname");
            }
        }
        // The server flattens aliases which reference managed destinations. A
        // remaining hostname destination should always resolve via ordinary DNS.
        if routes.values().any(|destination| routes.contains_key(destination)) {
            return Err("Hostname policy contains an unresolved alias");
        }
        Ok(HostnameRoutes(routes))
    }
}

impl HostnameRoutes {
    pub fn destination(&self, hostname: &str) -> Option<&str> {
        let hostname = normalized_hostname(hostname)?;
        self.0.get(&hostname).map(String::as_str)
    }

    pub fn hostnames(&self) -> impl Iterator<Item = &str> {
        self.0.keys().map(String::as_str)
    }
}

fn normalized_hostname(hostname: &str) -> Option<String> {
    let host = hostname.strip_suffix('.').unwrap_or(hostname);
    if host.is_empty()
        || host.len() > 253
        || host.bytes().any(|byte| matches!(byte, b':' | b'/' | b'%' | b'\\' | b'?' | b'#' | b'@' | b'*') || byte.is_ascii_whitespace())
    {
        return None;
    }
    let Host::Domain(domain) = Host::parse(host).ok()? else { return None };
    domain.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.as_bytes()[0].is_ascii_alphanumeric()
            && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
            && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }).then_some(domain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_only_exact_content_names_and_clears_an_empty_policy() {
        let policy: HostnamePolicy = serde_json::from_value(json!({
            "revision": "a".repeat(64),
            "rules": [
                {"hostname":"operations.site.example","kind":"ip","value":"2001:0DB8::1"},
                {"hostname":"video.site.example","kind":"alias","value":"edge.site.example"}
            ]
        })).unwrap();
        let routes = policy.routes().unwrap();
        assert_eq!(routes.destination("OPERATIONS.site.example."), Some("2001:db8::1"));
        assert_eq!(routes.destination("video.site.example"), Some("edge.site.example"));
        assert_eq!(routes.destination("other.video.site.example"), None);
        assert_eq!(routes.destination("edge.site.example"), None);
        assert!(HostnamePolicy { rules: vec![], ..policy }.routes().unwrap().hostnames().next().is_none());
    }

    #[test]
    fn rejects_invalid_rules_and_remaining_alias_chains() {
        for value in ["app.example", "other.example", "http://host.example", "[::1]", "name%2eexample"] {
            let policy = HostnamePolicy {
                revision: "a".repeat(64),
                rules: vec![
                    HostnameRule { hostname: "app.example".into(), kind: HostnameRuleKind::Alias, value: value.into() },
                    HostnameRule { hostname: "other.example".into(), kind: HostnameRuleKind::Ip, value: "192.0.2.1".into() },
                ],
            };
            assert!(policy.routes().is_err(), "{value}");
        }
    }
}
