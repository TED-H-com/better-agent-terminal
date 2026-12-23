use super::*;
use std::cell::RefCell;

const SERVER_PIN: &str = "0A:1B:2C:3D:4E:5F:60:71:82:93:A4:B5:C6:D7:E8:F9:\
                          0A:1B:2C:3D:4E:5F:60:71:82:93:A4:B5:C6:D7:E8:F9";
const CONTRACT_PIN: &str = "0A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F9";
const TOKEN_A: &str = "0123456789abcdef0123456789abcdef";
const TOKEN_B: &str = "fedcba9876543210fedcba9876543210";

fn info(port: u16, bound_host: &str, token: &str) -> RemoteConnectionInfo {
    RemoteConnectionInfo {
        port,
        token: token.into(),
        fingerprint: SERVER_PIN.into(),
        bound_host: bound_host.into(),
    }
}

fn running(port: u16) -> RemoteConnectionInfo {
    info(port, "127.0.0.1", TOKEN_A)
}

struct Data(tempfile::TempDir);

impl Data {
    fn new() -> Self {
        Self(tempfile::tempdir().unwrap())
    }
    fn path(&self) -> &Path {
        self.0.path()
    }
    fn bac(&self) -> PathBuf {
        self.path().join("bac")
    }
    fn descriptor(&self) -> PathBuf {
        self.bac().join("local-host.json")
    }
    fn token(&self) -> PathBuf {
        self.bac().join("local-host.token")
    }
    fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(self.bac())
            .map(|entries| {
                entries
                    .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }
    fn publish(&self, info: RemoteConnectionInfo) -> Sharing {
        publish(self.path(), || Some(info.clone()))
    }
}

// The contract's patterns, checked character by character:
//   url          ^wss://127\.0\.0\.1:[1-9][0-9]{0,4}$ with a port of at most 65535
//   fingerprint  ^[0-9A-F]{64}$
//   token        ^[!-~]{8,4096}\n?$
fn contract_url(url: &str) -> Option<u16> {
    let port = url.strip_prefix("wss://127.0.0.1:")?;
    let digits = port.len() <= 5
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.bytes().next().is_some_and(|b| b != b'0');
    if !digits {
        return None;
    }
    port.parse::<u32>()
        .ok()
        .filter(|port| *port <= 65535)
        .map(|port| port as u16)
}

fn contract_pin(pin: &str) -> bool {
    pin.len() == 64
        && pin
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
}

fn contract_token(bytes: &[u8]) -> bool {
    let body = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    (8..=4096).contains(&body.len()) && body.iter().all(|b| (b'!'..=b'~').contains(b))
}

/// The descriptor's port, after checking it has exactly the contract's keys and forms.
fn contract_descriptor(bytes: &[u8]) -> u16 {
    assert!(bytes.len() <= 4096);
    let value: serde_json::Value = serde_json::from_slice(bytes).unwrap();
    let object = value.as_object().unwrap();
    let mut keys: Vec<_> = object.keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["fingerprint", "schema", "url"]);
    assert!(object["schema"].is_u64() && object["schema"] == 1);
    assert!(contract_pin(object["fingerprint"].as_str().unwrap()));
    contract_url(object["url"].as_str().unwrap()).expect("the contract's address form")
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn the_server_pin_becomes_the_contracts_form() {
    assert_eq!(pin(SERVER_PIN).as_deref(), Some(CONTRACT_PIN));
    assert!(contract_pin(&pin(SERVER_PIN).unwrap()));
    for refused in [
        "",
        CONTRACT_PIN,
        &SERVER_PIN.to_lowercase(),
        &SERVER_PIN[3..],
        &format!("{SERVER_PIN}:00"),
        &SERVER_PIN.replacen(':', "", 1),
        &SERVER_PIN.replacen("0A", "0G", 1),
        &SERVER_PIN.replacen(':', "-", 1),
    ] {
        assert_eq!(pin(refused), None, "{refused:?}");
    }
}

#[test]
fn the_contract_checks_in_these_tests_refuse_other_forms() {
    assert_eq!(contract_url("wss://127.0.0.1:1"), Some(1));
    assert_eq!(contract_url("wss://127.0.0.1:65535"), Some(65535));
    for url in [
        "wss://127.0.0.1:0",
        "wss://127.0.0.1:065535",
        "wss://127.0.0.1:65536",
        "wss://127.0.0.1:9876/",
        "wss://localhost:9876",
        "ws://127.0.0.1:9876",
        "wss://127.0.0.1:",
    ] {
        assert_eq!(contract_url(url), None, "{url}");
    }
    assert!(
        contract_token(b"12345678\n")
            && !contract_token(b"1234567")
            && !contract_token(b"1234 5678")
    );
}

#[test]
fn hooks_create_nothing_without_a_descriptor() {
    let data = Data::new();
    refresh_after_start(data.path(), &running(4100)).unwrap();
    refresh_after_rotation(data.path(), TOKEN_B).unwrap();
    assert!(!data.bac().exists(), "no directory is created");
    fs::create_dir(data.bac()).unwrap();
    fs::write(data.bac().join("dashboard.json"), "{}").unwrap();
    refresh_after_start(data.path(), &running(4100)).unwrap();
    refresh_after_rotation(data.path(), TOKEN_B).unwrap();
    assert_eq!(data.names(), ["dashboard.json"]);
    assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Off);
}

#[test]
fn publishing_writes_both_private_files_in_the_contracts_forms() {
    let data = Data::new();
    assert_eq!(data.publish(running(4100)), Sharing::Shared);
    assert_eq!(data.names(), ["local-host.json", "local-host.token"]);
    let descriptor = fs::read(data.descriptor()).unwrap();
    assert_eq!(contract_descriptor(&descriptor), 4100);
    assert_eq!(
        String::from_utf8(descriptor).unwrap(),
        format!(r#"{{"schema":1,"url":"wss://127.0.0.1:4100","fingerprint":"{CONTRACT_PIN}"}}"#)
    );
    let token = fs::read(data.token()).unwrap();
    assert!(contract_token(&token));
    assert_eq!(token, TOKEN_A.as_bytes(), "the token file is the token");
    #[cfg(unix)]
    {
        assert_eq!(mode(&data.descriptor()), 0o600);
        assert_eq!(mode(&data.token()), 0o600);
        assert_eq!(mode(&data.bac()), 0o700);
    }
    assert!(fs::symlink_metadata(data.descriptor())
        .unwrap()
        .file_type()
        .is_file());
    assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Shared);
}

#[test]
fn only_a_server_on_the_loopback_address_is_published_and_always_at_127_0_0_1() {
    for bound in ["127.0.0.1", "0.0.0.0"] {
        let data = Data::new();
        assert_eq!(
            data.publish(info(4100, bound, TOKEN_A)),
            Sharing::Shared,
            "{bound}"
        );
        let descriptor = fs::read_to_string(data.descriptor()).unwrap();
        assert!(
            descriptor.contains(r#""url":"wss://127.0.0.1:4100""#),
            "{bound}"
        );
    }
    for bound in [
        "100.101.102.103",
        "192.168.1.20",
        "::1",
        "::",
        "localhost",
        "",
    ] {
        let data = Data::new();
        assert_eq!(
            data.publish(info(4100, bound, TOKEN_A)),
            Sharing::NotLoopback,
            "{bound}"
        );
        assert!(!data.bac().exists(), "nothing is written for {bound:?}");
    }
}

#[test]
fn a_connection_outside_the_contract_is_not_published() {
    for refused in [
        info(0, "127.0.0.1", TOKEN_A),
        info(4100, "127.0.0.1", "short"),
        info(4100, "127.0.0.1", "with space in it"),
        info(4100, "127.0.0.1", &"x".repeat(4097)),
        RemoteConnectionInfo {
            fingerprint: CONTRACT_PIN.into(),
            ..running(4100)
        },
    ] {
        let data = Data::new();
        assert_eq!(data.publish(refused), Sharing::Failed);
        assert!(!data.bac().exists());
    }
}

#[test]
fn publishing_without_a_running_server_writes_nothing() {
    let data = Data::new();
    assert_eq!(publish(data.path(), || None), Sharing::Failed);
    assert!(!data.bac().exists());
}

#[test]
fn replacing_the_files_leaves_no_other_file_behind() {
    let data = Data::new();
    for (port, token) in [(4100, TOKEN_A), (4101, TOKEN_B), (4101, TOKEN_A)] {
        assert_eq!(
            data.publish(info(port, "127.0.0.1", token)),
            Sharing::Shared
        );
        refresh_after_start(data.path(), &info(port, "127.0.0.1", token)).unwrap();
        refresh_after_rotation(data.path(), token).unwrap();
        assert_eq!(data.names(), ["local-host.json", "local-host.token"]);
    }
}

#[cfg(unix)]
#[test]
fn a_link_or_a_directory_in_place_of_a_file_fails_and_is_never_followed() {
    use std::os::unix::fs::symlink;
    let outside = Data::new();
    let target = outside.path().join("target");
    for name in ["local-host.json", "local-host.token"] {
        // A link to a file elsewhere.
        let data = Data::new();
        fs::create_dir(data.bac()).unwrap();
        fs::write(&target, "elsewhere").unwrap();
        symlink(&target, data.bac().join(name)).unwrap();
        assert_eq!(data.publish(running(4100)), Sharing::Failed, "{name}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "elsewhere");
        assert!(fs::symlink_metadata(data.bac().join(name))
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(
            refresh_after_start(data.path(), &running(4100)).is_err() || name == "local-host.token"
        );
        assert!(
            refresh_after_rotation(data.path(), TOKEN_B).is_err() || name == "local-host.token"
        );
        if name == "local-host.json" {
            assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Failed);
        }
        assert_eq!(data.names(), [name], "neither file is written");
        assert_eq!(fs::read_to_string(&target).unwrap(), "elsewhere");
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
        // A directory.
        let data = Data::new();
        fs::create_dir_all(data.bac().join(name)).unwrap();
        assert_eq!(data.publish(running(4100)), Sharing::Failed, "{name}");
        assert!(data.bac().join(name).is_dir());
        assert_eq!(fs::read_dir(data.bac().join(name)).unwrap().count(), 0);
    }
    // The directory itself is a link to a directory elsewhere.
    let data = Data::new();
    let elsewhere = outside.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    fs::write(elsewhere.join("local-host.json"), "elsewhere").unwrap();
    symlink(&elsewhere, data.bac()).unwrap();
    assert_eq!(data.publish(running(4100)), Sharing::Failed);
    assert_eq!(remove(data.path()), Sharing::Failed);
    assert!(refresh_after_start(data.path(), &running(4100)).is_err());
    assert!(refresh_after_rotation(data.path(), TOKEN_B).is_err());
    assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Failed);
    assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 1);
    assert_eq!(
        fs::read_to_string(elsewhere.join("local-host.json")).unwrap(),
        "elsewhere"
    );
}

#[cfg(unix)]
fn chmod(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
#[test]
fn the_accounts_own_folder_that_others_can_write_to_is_made_private_and_used() {
    for loose in [0o775, 0o777] {
        // Writing: the folder exists, for example from the agents' settings.
        let data = Data::new();
        fs::create_dir(data.bac()).unwrap();
        chmod(&data.bac(), loose);
        assert_eq!(data.publish(running(4100)), Sharing::Shared, "{loose:o}");
        assert_eq!(mode(&data.bac()), 0o700, "{loose:o}");
        assert_eq!(mode(&data.descriptor()), 0o600);
        // Reading: the state and the two hooks.
        chmod(&data.bac(), loose);
        assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Shared);
        assert_eq!(mode(&data.bac()), 0o700, "{loose:o}");
        chmod(&data.bac(), loose);
        refresh_after_rotation(data.path(), TOKEN_B).unwrap();
        assert_eq!(mode(&data.bac()), 0o700, "{loose:o}");
        assert_eq!(fs::read_to_string(data.token()).unwrap(), TOKEN_B);
        chmod(&data.bac(), loose);
        assert_eq!(remove(data.path()), Sharing::Off);
        assert!(data.names().is_empty());
    }
}

#[cfg(unix)]
#[test]
fn a_folder_that_is_private_enough_keeps_its_mode() {
    let data = Data::new();
    fs::create_dir(data.bac()).unwrap();
    chmod(&data.bac(), 0o755);
    assert_eq!(data.publish(running(4100)), Sharing::Shared);
    assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Shared);
    assert_eq!(mode(&data.bac()), 0o755);
}

#[cfg(unix)]
#[test]
fn a_link_or_a_file_named_like_the_folder_stays_refused_and_the_target_keeps_its_mode() {
    use std::os::unix::fs::symlink;
    let outside = tempfile::tempdir().unwrap();
    let elsewhere = outside.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    chmod(&elsewhere, 0o775);
    let data = Data::new();
    symlink(&elsewhere, data.bac()).unwrap();
    assert_eq!(data.publish(running(4100)), Sharing::Failed);
    assert_eq!(remove(data.path()), Sharing::Failed);
    assert_eq!(mode(&elsewhere), 0o775);
    assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);

    let data = Data::new();
    fs::write(data.bac(), "plain").unwrap();
    chmod(&data.bac(), 0o664);
    assert_eq!(data.publish(running(4100)), Sharing::Failed);
    assert_eq!(remove(data.path()), Sharing::Failed);
    assert_eq!(mode(&data.bac()), 0o664);
    assert_eq!(fs::read_to_string(data.bac()).unwrap(), "plain");
}

#[test]
fn a_rotation_rewrites_only_the_token_file() {
    let data = Data::new();
    assert_eq!(data.publish(running(4100)), Sharing::Shared);
    let descriptor = fs::read(data.descriptor()).unwrap();
    #[cfg(unix)]
    let inode = {
        use std::os::unix::fs::MetadataExt;
        fs::metadata(data.descriptor()).unwrap().ino()
    };
    refresh_after_rotation(data.path(), TOKEN_B).unwrap();
    assert_eq!(fs::read(data.token()).unwrap(), TOKEN_B.as_bytes());
    assert_eq!(fs::read(data.descriptor()).unwrap(), descriptor);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(fs::metadata(data.descriptor()).unwrap().ino(), inode);
        assert_eq!(mode(&data.token()), 0o600);
    }
    assert!(refresh_after_rotation(data.path(), "bad token").is_err());
    assert_eq!(fs::read(data.token()).unwrap(), TOKEN_B.as_bytes());
    assert_eq!(
        state(data.path(), Some(&info(4100, "127.0.0.1", TOKEN_B))),
        Sharing::Shared
    );
}

#[test]
fn a_start_rewrites_the_token_and_the_descriptor_only_on_the_loopback_address() {
    let data = Data::new();
    assert_eq!(data.publish(running(4100)), Sharing::Shared);
    refresh_after_start(data.path(), &info(4200, "0.0.0.0", TOKEN_B)).unwrap();
    assert_eq!(
        contract_descriptor(&fs::read(data.descriptor()).unwrap()),
        4200
    );
    assert_eq!(fs::read(data.token()).unwrap(), TOKEN_B.as_bytes());
    let descriptor = fs::read(data.descriptor()).unwrap();
    let tailscale = info(4300, "100.101.102.103", TOKEN_A);
    refresh_after_start(data.path(), &tailscale).unwrap();
    assert_eq!(
        fs::read(data.descriptor()).unwrap(),
        descriptor,
        "left as it was"
    );
    assert_eq!(fs::read(data.token()).unwrap(), TOKEN_A.as_bytes());
    assert_eq!(state(data.path(), Some(&tailscale)), Sharing::NotLoopback);
}

#[test]
fn stopping_removes_the_descriptor_first_and_can_repeat() {
    let data = Data::new();
    assert_eq!(remove(data.path()), Sharing::Off, "nothing to remove");
    assert!(!data.bac().exists());
    assert_eq!(data.publish(running(4100)), Sharing::Shared);
    fs::write(data.bac().join("dashboard.json"), "{}").unwrap();
    assert_eq!(remove(data.path()), Sharing::Off);
    assert_eq!(data.names(), ["dashboard.json"]);
    assert_eq!(remove(data.path()), Sharing::Off, "again");
    assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Off);
    // When the token file cannot be removed, the descriptor is gone already.
    assert_eq!(data.publish(running(4100)), Sharing::Shared);
    fs::remove_file(data.token()).unwrap();
    fs::create_dir(data.token()).unwrap();
    assert_eq!(remove(data.path()), Sharing::Failed);
    assert!(!data.descriptor().exists());
    assert!(data.token().is_dir());
}

#[test]
fn the_state_follows_the_files_and_the_running_server() {
    let data = Data::new();
    assert_eq!(state(data.path(), None), Sharing::Off);
    assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Off);
    assert_eq!(data.publish(running(4100)), Sharing::Shared);
    assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Shared);
    assert_eq!(state(data.path(), None), Sharing::ServerStopped);
    let tailscale = info(4100, "100.101.102.103", TOKEN_A);
    assert_eq!(state(data.path(), Some(&tailscale)), Sharing::NotLoopback);
    // Files that no longer describe the running server.
    assert_eq!(state(data.path(), Some(&running(4101))), Sharing::Failed);
    assert_eq!(
        state(data.path(), Some(&info(4100, "127.0.0.1", TOKEN_B))),
        Sharing::Failed
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(data.token(), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(state(data.path(), Some(&running(4100))), Sharing::Failed);
    }
}

#[test]
fn publishing_writes_again_when_the_connection_changed_meanwhile() {
    let data = Data::new();
    // The token changes between reading the connection and writing the files.
    let reads = RefCell::new(0);
    let shared = publish(data.path(), || {
        let mut reads = reads.borrow_mut();
        *reads += 1;
        Some(info(
            4100,
            "127.0.0.1",
            if *reads == 1 { TOKEN_A } else { TOKEN_B },
        ))
    });
    assert_eq!(shared, Sharing::Shared);
    assert_eq!(fs::read(data.token()).unwrap(), TOKEN_B.as_bytes());
    // A connection that keeps changing is reported, not guessed.
    let data = Data::new();
    let port = RefCell::new(4100);
    let shared = publish(data.path(), || {
        *port.borrow_mut() += 1;
        Some(running(*port.borrow()))
    });
    assert_eq!(shared, Sharing::Failed);
}

#[test]
fn the_state_is_sent_as_one_of_five_names() {
    let names: Vec<_> = [
        Sharing::Off,
        Sharing::Shared,
        Sharing::ServerStopped,
        Sharing::NotLoopback,
        Sharing::Failed,
    ]
    .iter()
    .map(|s| serde_json::to_value(s).unwrap())
    .collect();
    assert_eq!(
        serde_json::Value::Array(names),
        serde_json::json!(["off", "shared", "serverStopped", "notLoopback", "failed"])
    );
}

#[test]
fn sharing_is_not_available_outside_unix() {
    // Unix modes make both files readable by the person alone: everything goes
    // on to the files as before.
    assert_eq!(unavailable(true), None);
    // Elsewhere the files would inherit the data directory's access list:
    // nothing is written or refreshed, and the dialog says so.
    assert_eq!(unavailable(false), Some(Sharing::Unsupported));
    assert_eq!(
        serde_json::to_value(Sharing::Unsupported).unwrap(),
        serde_json::json!("unsupported")
    );
}

// The decision for other platforms cannot run here, so check that every
// function that writes or reports the files asks for it first, and that a
// removal still runs before it is asked.
#[test]
fn every_function_that_writes_or_reports_the_files_asks_the_platform_first() {
    let source = include_str!("local_host.rs").replace("\r\n", "\n");
    let body = |function: &str| {
        let (_, after) = source.split_once(function).expect(function);
        let (_, body) = after.split_once(" {\n").expect(function);
        body.split("\n}\n").next().unwrap_or_default().to_owned()
    };
    for function in [
        "pub(crate) fn state(",
        "pub(crate) fn publish(",
        "fn refresh_after_start(",
        "fn refresh_after_rotation(",
    ] {
        let body = body(function);
        let first = body.trim_start().lines().next().unwrap_or_default();
        assert!(
            first.starts_with("if ") && first.contains("unavailable(cfg!(unix))"),
            "{function} {first}"
        );
    }
    let remove = body("pub(crate) fn remove(");
    let (removal, answer) = remove
        .split_once("unavailable(cfg!(unix))")
        .expect("remove");
    assert!(removal.contains("remove_entry(&dir, DESCRIPTOR)") && answer.contains("Sharing::Off"));
}
