//! A selector for an authorized Connector projection. A BAT workspace ID alone
//! cannot identify a PM workspace. The renderer never picks a host, PM ID or URL.
use reqwest::Url;
use serde::Deserialize;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Selection {
    op: String,
    workspace_id: String,
    remote_profile_id: Option<String>,
}

fn valid(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

impl Selection {
    pub(super) fn parse(body: &serde_json::Value) -> Result<Self, &'static str> {
        let bad = "Invalid Dashboard request";
        let value: Self = serde_json::from_value(body.clone()).map_err(|_| bad)?;
        if value.op != "workMap"
            || !valid(&value.workspace_id)
            || value
                .remote_profile_id
                .as_deref()
                .is_some_and(|id| !valid(id))
        {
            return Err(bad);
        }
        Ok(value)
    }

    // Only the invoking BAT window has a profile. The private Dashboard
    // window remains outside the BAT registry and cannot invoke commands.
    #[cfg(feature = "desktop")]
    pub(super) fn resolve(&self, app: &tauri::AppHandle, label: &str) -> Option<Scope> {
        use super::Windows;
        use tauri::Manager;

        let alias = crate::window_registry::profile_id_for_window(app, label)?;
        let entry = crate::commands::profile::profile_get(app.clone(), alias)?;
        match (entry.kind.as_str(), &self.remote_profile_id) {
            ("remote", Some(profile))
                if entry.remote_profile_id.as_deref().unwrap_or("default") == profile =>
            {
                let peer = app
                    .try_state::<crate::remote_client::RustRemoteClientState>()?
                    .direct_dashboard_peer(label)?;
                if normalize(&peer)? != normalize(entry.remote_fingerprint.as_deref()?)? {
                    return None;
                }
                Scope::new(&peer, profile, &self.workspace_id)
            }
            ("local", None) => Scope::new(
                &app.connection()?.fingerprint,
                &entry.id,
                &self.workspace_id,
            ),
            _ => None,
        }
    }
}

fn normalize(pin: &str) -> Option<String> {
    let value = pin.to_ascii_uppercase();
    if value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit()) {
        Some(value)
    } else {
        crate::bac_local_host::pin(&value)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Scope {
    Fleet,
    Workspace([u8; 32]),
}

impl Scope {
    pub(super) fn new(pin: &str, profile: &str, workspace: &str) -> Option<Self> {
        if !valid(profile) || !valid(workspace) {
            return None;
        }
        let input = serde_json::to_vec(&[normalize(pin)?.as_str(), profile, workspace]).ok()?;
        Some(Self::Workspace(Sha256::digest(input).into()))
    }

    fn fragment(self) -> String {
        let Self::Workspace(bytes) = self else {
            return "/work-map".to_owned();
        };
        let digest: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        format!("/work-map/bat/{digest}")
    }

    // Run at document start so the application never first requests the
    // unscoped projection for a workspace. Routes use literals and a hex digest.
    pub(super) fn initial_route(self) -> String {
        format!(
            "if (window === window.top && location.protocol === 'http:' && location.hostname === '127.0.0.1' && location.port && location.pathname === '/dashboard/' && !location.hash) history.replaceState(history.state, '', '#{}');",
            self.fragment()
        )
    }
}

pub(super) fn destination(mut url: Url, scope: Option<Scope>) -> Result<Option<Url>, ()> {
    let on_dashboard = url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some_and(|p| p > 0)
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/dashboard/";
    let target = match scope {
        Some(map) if on_dashboard => map.fragment(),
        Some(_) => return Err(()),
        // The fleet button returns from the scoped map. Ordinary Dashboard
        // links, discussions and in-progress editing views keep their place.
        None if on_dashboard
            && url
                .fragment()
                .is_some_and(|f| f.starts_with("/work-map/bat/")) =>
        {
            Scope::Fleet.fragment()
        }
        None => return Ok(None),
    };
    if url.fragment() == Some(&target) {
        return Ok(None);
    }
    url.set_fragment(Some(&target));
    Ok(Some(url))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn renderer_can_supply_only_bat_ids() {
        let valid = json!({"op":"workMap","remoteProfileId":"default","workspaceId":"work"});
        assert!(Selection::parse(&valid).is_ok());
        for key in ["host", "fingerprint", "projectId", "url", "path"] {
            let mut attempt = valid.clone();
            attempt[key] = json!("extra");
            assert!(Selection::parse(&attempt).is_err());
        }
        for invalid in [
            json!({"op":"workMap","workspaceId":""}),
            json!({"op":"open","workspaceId":"work"}),
            json!({"op":"workMap","workspaceId":"work","remoteProfileId":""}),
            json!({"op":"workMap","workspaceId":"ws\n"}),
        ] {
            assert!(Selection::parse(&invalid).is_err());
        }
    }

    #[test]
    fn compact_utf8_binding_matches_connector() {
        let pin = ["ab"; 32].join(":");
        let scope = Scope::new(&pin, "default", "工作-01").unwrap();
        let fixture =
            "/work-map/bat/08a420a99445c6be57cdd821f0af239352699917df39d62c9ccfc03cd2831c1b";
        assert_eq!(scope.fragment(), fixture);
        assert!(scope.initial_route().contains(fixture));
        assert!(!scope.initial_route().contains("工作"));
        assert!(Some(scope) == Scope::new(&"AB".repeat(32), "default", "工作-01"));
        assert!(Some(scope) != Scope::new(&pin, "other", "工作-01"));
        assert!(Some(scope) != Scope::new(&pin, "default", "工作-02"));
        assert!(Scope::new("no pin", "default", "work").is_none());
    }

    #[test]
    fn only_retarget_own_dashboard_and_keep_other_deep_links() {
        let scope = Scope::new(&"AB".repeat(32), "default", "work").unwrap();
        for other in [
            "http://127.0.0.1:2000/api/v1/browser-handoff",
            "http://127.0.0.1:2000/dashboard/other",
            "https://example.org/dashboard/",
            "file:///dashboard/",
        ] {
            assert!(destination(Url::parse(other).unwrap(), Some(scope)).is_err());
        }
        let current = Url::parse("http://127.0.0.1:2000/dashboard/?mode=embedded#/work/1").unwrap();
        assert_eq!(destination(current.clone(), None), Ok(None));
        let scoped = destination(current, Some(scope)).unwrap().unwrap();
        assert_eq!(scoped.fragment(), Some(scope.fragment().as_str()));
        assert_eq!(scoped.query(), Some("mode=embedded"));
        assert_eq!(destination(scoped.clone(), Some(scope)), Ok(None));
        assert_eq!(
            destination(scoped, None).unwrap().unwrap().fragment(),
            Some("/work-map")
        );
    }
}
