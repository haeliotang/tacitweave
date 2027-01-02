// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GenieStatus {
    pub configured: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

/// Coarse check: https and no embedded credentials. It does not parse the
/// address, so a malformed host or port can pass here; the application decides
/// with a URL parser (`isSecureGenieUrl` in src/genie/config.ts).
fn looks_secure(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '\\', '?', '#']).next().unwrap_or("");
    scheme.eq_ignore_ascii_case("https")
        && !authority.is_empty()
        && !authority.starts_with(':')
        && !authority.contains('@')
        && !url.contains(|c: char| c.is_whitespace() || c.is_control())
}

pub fn status_from(env: &BTreeMap<String, String>) -> GenieStatus {
    let api_key = env.get("GENIE_API_KEY").map(String::as_str).unwrap_or("");
    let base_url = env.get("GENIE_BASE_URL").map(String::as_str).unwrap_or("");
    let model_id = env.get("GENIE_MODEL_ID").map(String::as_str).unwrap_or("");
    if api_key.trim().is_empty() || model_id.trim().is_empty() || !looks_secure(base_url) {
        return GenieStatus {
            configured: false,
            reason: "GENIE_API_KEY, GENIE_BASE_URL (https, without credentials) and GENIE_MODEL_ID must all be configured; no network request is made.".into(),
            model_id: None,
            base_url: None,
        };
    }
    GenieStatus {
        configured: true,
        reason: "configuration is present; the address was checked only for https and embedded credentials, not for validity; account and API access still need verification.".into(),
        model_id: Some(model_id.to_string()),
        base_url: Some(base_url.to_string()),
    }
}

pub fn run(args: &[String]) -> Result<(), String> {
    if !args.is_empty() {
        return Err("usage: tacitweave-ops genie-status".into());
    }
    let env: BTreeMap<String, String> = std::env::vars().collect();
    println!(
        "{}",
        serde_json::to_string_pretty(&status_from(&env)).map_err(|error| error.to_string())?
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_unconfigured_without_all_fields() {
        let mut env = BTreeMap::new();
        env.insert("GENIE_API_KEY".into(), "placeholder".into());
        let status = status_from(&env);
        assert!(!status.configured);
        assert!(status.reason.contains("must all be configured"));
    }

    #[test]
    fn accepts_only_https_without_credentials() {
        let configured = |url: &str| {
            status_from(&BTreeMap::from([
                ("GENIE_API_KEY".into(), "placeholder".into()),
                ("GENIE_BASE_URL".into(), url.into()),
                ("GENIE_MODEL_ID".into(), "genie-4".into()),
            ]))
            .configured
        };
        for url in [
            "https://example.invalid",
            "HTTPS://example.invalid:8443/v1/@me",
        ] {
            assert!(configured(url), "{url}");
        }
        for url in [
            "",
            "not-a-url",
            "http://example.invalid",
            "https://",
            "https:///path",
            "https://user:pw@example.invalid",
            "https://token@example.invalid/v1",
            "https://example.invalid\n",
        ] {
            assert!(!configured(url), "{url}");
        }
    }

    #[test]
    fn says_that_the_address_is_not_validated() {
        // The application's URL parser refuses this port.
        let status = status_from(&BTreeMap::from([
            ("GENIE_API_KEY".into(), "placeholder".into()),
            ("GENIE_BASE_URL".into(), "https://a.example:99999".into()),
            ("GENIE_MODEL_ID".into(), "genie-4".into()),
        ]));
        assert!(
            status.reason.contains("not for validity"),
            "{}",
            status.reason
        );
    }

    #[test]
    fn reports_configured_without_exposing_the_key() {
        let env = BTreeMap::from([
            ("GENIE_API_KEY".into(), "secret".into()),
            ("GENIE_BASE_URL".into(), "https://example.invalid".into()),
            ("GENIE_MODEL_ID".into(), "genie-4".into()),
        ]);
        let status = status_from(&env);
        assert!(status.configured);
        assert!(!serde_json::to_string(&status).unwrap().contains("secret"));
    }
}
