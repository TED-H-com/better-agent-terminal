//! Opt-in desktop Fleet catalog. The native profile store owns selection,
//! credentials, snapshots and transport. Never run this from the headless API.
use super::*;
use serde::Deserialize;
use std::{
    collections::HashSet,
    io::{Read, Write},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: u8,
    profiles: Vec<Remote>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Remote {
    id: String,
    name: String,
    remote_host: String,
    remote_port: u16,
    remote_profile_id: String,
    remote_fingerprint: String,
    ssh_target: Option<String>,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid or conflicting Fleet profile",
    )
}

fn safe_id(s: &str) -> bool {
    s.len() <= 96
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}

fn validate(c: &Catalog) -> io::Result<()> {
    let mut ids = HashSet::new();
    let mut routes = HashSet::new();
    let mut pins = HashSet::new();
    if c.version != 1 || c.profiles.len() > 256 {
        return Err(invalid());
    }
    for p in &c.profiles {
        let id = p.id.to_ascii_lowercase();
        let host = p.remote_host.to_ascii_lowercase();
        let pin = p.remote_fingerprint.to_ascii_lowercase();
        if !safe_id(&id)
            || matches!(
                id.as_str(),
                "default" | "index" | "con" | "prn" | "aux" | "nul"
            )
            || !safe_id(&p.remote_profile_id)
            || p.name.trim().is_empty()
            || p.name.len() > 256
            || p.name.chars().any(char::is_control)
            || p.remote_port == 0
            || host.len() > 253
            || !host.starts_with(|c: char| c.is_ascii_alphanumeric())
            || !host
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
            || pin.len() != 95
            || !pin
                .split(':')
                .all(|pair| pair.len() == 2 && pair.bytes().all(|b| b.is_ascii_hexdigit()))
            || !ids.insert(id)
            || !pins.insert(pin)
            || !routes.insert((
                p.ssh_target.as_ref().map(|s| s.to_ascii_lowercase()),
                host.clone(),
                p.remote_port,
            ))
        {
            return Err(invalid());
        }
        if let Some(alias) = &p.ssh_target {
            if !matches!(host.as_str(), "localhost" | "127.0.0.1")
                || !safe_id(&alias.replace('.', "_"))
            {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

fn additions<'a>(c: &'a Catalog, index: &ProfileIndex) -> io::Result<Vec<&'a Remote>> {
    let mut pending = Vec::new();
    for p in &c.profiles {
        let mut found = false;
        for old in &index.profiles {
            let route = old.ssh_target.as_deref().map(str::to_ascii_lowercase)
                == p.ssh_target.as_deref().map(str::to_ascii_lowercase)
                && old
                    .remote_host
                    .as_ref()
                    .is_some_and(|v| v.eq_ignore_ascii_case(&p.remote_host))
                && old.remote_port == Some(u32::from(p.remote_port));
            let pin = old
                .remote_fingerprint
                .as_ref()
                .is_some_and(|v| v.eq_ignore_ascii_case(&p.remote_fingerprint));
            if !old.id.eq_ignore_ascii_case(&p.id) && !route && !pin {
                continue;
            }
            if found
                || old.id != p.id
                || old.kind != "remote"
                || !route
                || !pin
                || old.remote_profile_id.as_ref() != Some(&p.remote_profile_id)
            {
                return Err(invalid());
            }
            found = true;
        }
        if !found {
            pending.push(p);
        }
    }
    Ok(pending)
}

fn regular(path: &Path, directory: bool) -> io::Result<bool> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(invalid());
        }
    }
    if !(if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }) {
        return Err(invalid());
    }
    Ok(true)
}

pub(super) fn sync(data: &Path) -> io::Result<()> {
    let path = data.join("fleet-profiles.json");
    if !regular(&path, false)? {
        return Ok(());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(256 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > 256 * 1024 {
        return Err(invalid());
    }
    let c: Catalog = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    validate(&c)?;
    let dir = data.join("profiles");
    regular(&dir, true)?;
    {
        let _guard = profile_index_guard();
        for name in ["index.json", "index.json.bak"] {
            let index = dir.join(name);
            if regular(&index, false)? && name == "index.json" {
                serde_json::from_slice::<ProfileIndex>(&fs::read(index)?).map_err(|_| invalid())?;
            }
        }
        if additions(&c, &read_catalog_unlocked(&dir)?)?.is_empty() {
            return Ok(());
        }
    }
    // Recheck under the store's transaction lock. Stage only new, empty
    // snapshots. An interrupted write can resume only with the identical bytes.
    update_index_at(&dir, |index| {
        let mut staged = Vec::new();
        let now = now_millis();
        for p in additions(&c, index)? {
            let entry = ProfileEntry {
                id: p.id.clone(),
                name: p.name.clone(),
                kind: "remote".into(),
                remote_host: Some(p.remote_host.clone()),
                remote_port: Some(p.remote_port.into()),
                remote_token: None,
                remote_fingerprint: Some(p.remote_fingerprint.clone()),
                remote_profile_id: Some(p.remote_profile_id.clone()),
                remote_profile_name: None,
                ssh_target: p.ssh_target.clone(),
                created_at: now,
                updated_at: now,
            };
            let file = profile_path(&dir, &entry.id);
            let bytes = serde_json::to_vec(&empty_snapshot(&entry))?;
            if regular(&file, false)? {
                if fs::read(file)? != bytes {
                    return Err(invalid());
                }
            } else {
                staged.push((file, bytes));
            }
            index.profiles.push(entry);
        }
        fs::create_dir_all(&dir)?;
        for (file, bytes) in staged {
            let mut options = fs::OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut stream = options.open(file)?;
            stream.write_all(&bytes)?;
            stream.sync_all()?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn record() -> Value {
        json!({"id":"edge","name":"Edge","remoteHost":"localhost","remotePort":9876,
        "remoteProfileId":"default","remoteFingerprint":vec!["AB";32].join(":"),"sshTarget":"edge-route"})
    }
    #[test]
    fn fleet_rejects_credentials_bad_routes_duplicates_and_unpinned_profiles() {
        for (key, value) in [
            ("remoteToken", json!("fixture")),
            ("id", json!("../x")),
            ("remoteFingerprint", json!("AA")),
            ("sshTarget", json!("-F")),
            ("remoteHost", json!("other")),
        ] {
            let mut p = record();
            p[key] = value;
            let c = serde_json::from_value::<Catalog>(json!({"version":1,"profiles":[p]}));
            assert!(c.is_err() || validate(&c.unwrap()).is_err());
        }
        let c =
            serde_json::from_value(json!({"version":1,"profiles":[record(),record()]})).unwrap();
        assert!(validate(&c).is_err());
    }
    #[test]
    fn fleet_is_additive_idempotent_and_preserves_manual_state() {
        let data = std::env::temp_dir().join(format!(
            "suite-fleet-{}-{}",
            std::process::id(),
            now_millis()
        ));
        fs::create_dir(&data).unwrap();
        let file = data.join("fleet-profiles.json");
        let dir = data.join("profiles");
        let write = |profiles: Value| {
            fs::write(&file, json!({"version":1,"profiles":profiles}).to_string()).unwrap()
        };
        let mut direct = record();
        direct["id"] = json!("direct");
        direct["remoteHost"] = json!("example.test");
        direct["sshTarget"] = Value::Null;
        direct["remoteFingerprint"] = json!(vec!["cc"; 32].join(":"));
        write(json!([record(), direct]));
        sync(&data).unwrap();
        let index = read_index_at(&dir);
        assert_eq!(index.profiles.len(), 3);
        assert_eq!(index.active_profile_ids, ["default"]);
        assert_eq!(index.profiles[1].ssh_target.as_deref(), Some("edge-route"));
        assert!(index.profiles[2].ssh_target.is_none());
        assert!(read_snapshot_at(&dir, "edge").is_some());
        let old = fs::read(dir.join("index.json")).unwrap();
        sync(&data).unwrap();
        assert!(!dir.join("index.json.bak").exists());
        let mut conflict = record();
        conflict["remoteFingerprint"] = json!(vec!["ff"; 32].join(":"));
        write(json!([conflict]));
        assert!(sync(&data).is_err());
        assert_eq!(old, fs::read(dir.join("index.json")).unwrap());
        fs::remove_dir_all(data).unwrap();
    }
}
