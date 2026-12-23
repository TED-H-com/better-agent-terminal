//! Desktop update policy. Keep the reason local to the app and give remote
//! clients the same replies as a host with no newer release.

use serde_json::{json, Value};

pub(crate) const WITHHELD_REASON: Option<&str> =
    Some("this build is not an official release of the upstream application");

pub(crate) fn check_native(current_version: &str, channel: &str) -> Value {
    json!({ "available": false, "currentVersion": current_version, "channel": channel })
}

pub(crate) fn install() -> Value {
    json!({ "installed": false, "reason": "up-to-date" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_build_withholds_updates() {
        assert_eq!(
            WITHHELD_REASON,
            Some("this build is not an official release of the upstream application")
        );
    }

    #[test]
    fn native_check_echoes_the_requested_channel() {
        for channel in ["stable", "pre", "other"] {
            assert_eq!(
                check_native("1.2.3", channel),
                json!({
                    "available": false, "currentVersion": "1.2.3", "channel": channel
                })
            );
        }
    }

    #[test]
    fn install_reports_nothing_to_install() {
        assert_eq!(
            install(),
            json!({ "installed": false, "reason": "up-to-date" })
        );
    }
}
