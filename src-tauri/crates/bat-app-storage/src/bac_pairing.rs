//! Local, user-initiated profile migration. No IPC-provided paths or secret-bearing replies.
use super::*;

fn invalid() -> io::Error {
    io::Error::other("Cannot verify local BAT pairing data")
}

fn regular(path: &Path, dir: bool) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(invalid());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != fs::metadata(path.parent().ok_or_else(invalid)?)?.uid()
            || meta.mode() & 0o022 != 0
        {
            return Err(invalid());
        }
    }
    if meta.is_symlink()
        || (if dir {
            !meta.is_dir()
        } else {
            !meta.is_file() || meta.len() > 4 * 1024 * 1024
        })
    {
        return Err(invalid());
    }
    Ok(())
}

fn index(root: &Path) -> io::Result<ProfileIndex> {
    regular(root, true)?;
    let dir = root.join("profiles");
    regular(&dir, true)?;
    let path = dir.join(INDEX_FILE);
    regular(&path, false)?;
    let parsed = read_index_file(&path)?.ok_or_else(invalid)?;
    let mut ids = HashSet::new();
    if parsed.profiles.len() > 4096
        || parsed
            .profiles
            .iter()
            .any(|p| p.id.is_empty() || !ids.insert(&p.id))
    {
        return Err(invalid());
    }
    Ok(parsed)
}

fn store(dir: &Path, source: bool) -> io::Result<RemoteTokenStore> {
    let path = dir.join(TOKEN_FILE);
    if !source && !path.try_exists()? && !path.is_symlink() {
        return Ok(RemoteTokenStore::default());
    }
    regular(&path, false)?;
    let raw: Value = serde_json::from_slice(&fs::read(&path)?).map_err(|_| invalid())?;
    match raw.get("enc") {
        Some(Value::Bool(true)) if source => read_electron_safe_storage_token_store(
            dir,
            raw.get("data")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?,
        )
        .ok_or_else(invalid),
        Some(Value::Bool(false)) => serde_json::from_str(
            raw.get("data")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?,
        )
        .map_err(|_| invalid()),
        None => serde_json::from_value(raw).map_err(|_| invalid()),
        _ => Err(invalid()),
    }
}

fn identity(p: &ProfileEntry) -> Option<(String, &str)> {
    if p.kind != "remote" || p.remote_host.as_deref()?.trim().is_empty() {
        return None;
    }
    let pin = p.remote_fingerprint.as_deref()?;
    if pin.len() != 95
        || !pin
            .split(':')
            .all(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return None;
    }
    Some((
        pin.to_ascii_uppercase(),
        p.remote_profile_id.as_deref().unwrap_or("default"),
    ))
}

fn filled(s: &str) -> bool {
    !s.trim().is_empty()
}

/// With apply=false only check metadata. The UI receives a count, never the source catalog.
/// Pair using the authenticated server identity and remote profile, even if local IDs differ.
pub fn migrate(data: &Path, config: &Path, suite: &Path, apply: bool) -> io::Result<usize> {
    let _lock = profile_index_guard();
    if suite != data.join("com.tedh.bat-suite") {
        return Err(invalid());
    }
    let source = [
        config.join("BetterAgentTerminal"),
        data.join("org.tonyq.better-agent-terminal"),
        data.join("com.tonyq.better-agent-terminal"),
    ]
    .into_iter()
    .find(|root| root.join("profiles").join(TOKEN_FILE).is_file());
    let Some(source) = source else { return Ok(0) };
    let old = index(&source)?;
    let dir = suite.join("profiles");
    let mut new = if dir.join(INDEX_FILE).try_exists()? || dir.join(INDEX_FILE).is_symlink() {
        index(suite)?
    } else {
        regular(suite, true)?;
        if dir.try_exists()? || dir.is_symlink() {
            regular(&dir, true)?;
        }
        if dir.join(INDEX_BACKUP_FILE).try_exists()? {
            return Err(invalid());
        }
        default_index()
    };
    let mut dest = store(&dir, false)?;
    let src_dir = source.join("profiles");
    regular(&src_dir.join(TOKEN_FILE), false)?;
    // A new installation has no targets to match. Create inactive aliases only on
    // an explicit import, with fresh safe IDs and no windows, snapshots or sessions.
    if !new.profiles.iter().any(|p| p.kind == "remote") {
        let mut seen = HashSet::new();
        let mut duplicate = HashSet::new();
        for key in old.profiles.iter().filter_map(identity) {
            if !seen.insert(key.clone()) {
                duplicate.insert(key);
            }
        }
        let eligible = old.profiles.iter().filter(|p| {
            identity(p).is_some_and(|k| !duplicate.contains(&k))
                && !p.name.trim().is_empty()
                && p.remote_port.is_none_or(|port| (1..=65535).contains(&port))
                && p.ssh_target
                    .as_deref()
                    .is_none_or(|s| !s.starts_with('-') && !s.chars().any(char::is_whitespace))
        });
        if !apply {
            return Ok(eligible.count());
        }
        let original = store(&src_dir, true)?;
        let mut count = 0;
        for p in eligible {
            let Some(value) = original.tokens.get(&p.id).filter(|v| filled(v)) else {
                continue;
            };
            let mut entry = p.clone();
            entry.id = format!("paired-{:032x}", rand::random::<u128>());
            if dest.tokens.contains_key(&entry.id) || new.profiles.iter().any(|x| x.id == entry.id)
            {
                return Err(invalid());
            }
            entry.remote_token = None;
            dest.tokens.insert(entry.id.clone(), value.clone());
            new.profiles.push(entry);
            count += 1;
        }
        if count > 0 {
            // Publish inactive aliases first. If the token write fails, a subsequent
            // import can repair the aliases via the normal matching path.
            write_index_at_unlocked(&dir, new)?;
            write_token_store(&dir, &dest)?;
        }
        return Ok(count);
    }
    let mut pairs = Vec::new();
    for target in &new.profiles {
        let Some(key) = identity(target) else {
            continue;
        };
        if target.remote_token.as_deref().is_some_and(filled)
            || dest.tokens.get(&target.id).is_some_and(|v| filled(v))
        {
            continue;
        }
        let mut matches = old
            .profiles
            .iter()
            .filter(|p| identity(p).as_ref() == Some(&key));
        if let (Some(p), None) = (matches.next(), matches.next()) {
            pairs.push((&target.id, &p.id));
        }
    }
    if !apply || pairs.is_empty() {
        return Ok(pairs.len());
    }
    let original = store(&src_dir, true)?;
    let mut count = 0;
    for (target, key) in pairs {
        if let Some(value) = original.tokens.get(key).filter(|v| filled(v)) {
            dest.tokens.insert(target.clone(), value.clone());
            count += 1;
        }
    }
    if count != 0 {
        write_token_store(&dir, &dest)?;
    }
    Ok(count)
}

/// Commit the verified token only if the same route is still unpaired.
pub fn pair(suite: &Path, expected: ProfileEntry, token: String) -> io::Result<()> {
    let _lock = profile_index_guard();
    if identity(&expected).is_none()
        || token.is_empty()
        || token.len() > 8192
        || token.chars().any(char::is_whitespace)
    {
        return Err(invalid());
    }
    let catalog = index(suite)?;
    let target = catalog
        .profiles
        .iter()
        .find(|p| p.id == expected.id)
        .ok_or_else(invalid)?;
    if target.kind != "remote"
        || target.remote_host != expected.remote_host
        || target.remote_port != expected.remote_port
        || target.ssh_target != expected.ssh_target
        || target.remote_profile_id != expected.remote_profile_id
        || target.remote_fingerprint != expected.remote_fingerprint
        || target.remote_token.as_deref().is_some_and(filled)
    {
        return Err(invalid());
    }
    let dir = suite.join("profiles");
    let mut dest = store(&dir, false)?;
    if dest.tokens.get(&target.id).is_some_and(|s| filled(s)) {
        return Err(invalid());
    }
    dest.tokens.insert(target.id.clone(), token);
    write_token_store(&dir, &dest)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn profile(id: &str, byte: u8) -> Value {
        json!({"id":id,"type":"remote","name":"test","remoteHost":"localhost","remotePort":9876,
           "remoteProfileId":"default","remoteFingerprint":vec![format!("{byte:02X}");32].join(":"),"createdAt":0,"updatedAt":0})
    }
    fn fixture() -> (Fixture, PathBuf, PathBuf) {
        let data = std::env::temp_dir().join(format!("suite-pairing-{}", rand::random::<u64>()));
        let src = data.join("org.tonyq.better-agent-terminal");
        let dst = data.join("com.tedh.bat-suite");
        let populate = |root: &Path, profiles: Value, tokens: Value| {
            let dir = root.join("profiles");
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join(INDEX_FILE),
                json!({"profiles":profiles}).to_string(),
            )
            .unwrap();
            write_token_store(
                &dir,
                &serde_json::from_value(json!({"tokens":tokens})).unwrap(),
            )
            .unwrap();
        };
        populate(
            &src,
            json!([profile("alpha", 1), profile("beta", 2), profile("gamma", 3)]),
            json!({"alpha":"a","beta":"b","gamma":"g"}),
        );
        populate(
            &dst,
            json!([profile("new", 1), profile("beta", 4), profile("kept", 3)]),
            json!({"kept":"prior"}),
        );
        (Fixture(data), src, dst)
    }
    #[test]
    fn joins_only_unique_identity_and_keeps_existing_entries() {
        let (root, src, dst) = fixture();
        let file = src.join("profiles").join(TOKEN_FILE);
        let original = fs::read(&file).unwrap();
        let dir = dst.join("profiles");
        assert_eq!(migrate(&root.0, &root.0, &dst, false).unwrap(), 1);
        assert_eq!(store(&dir, false).unwrap().tokens.len(), 1);
        assert_eq!(migrate(&root.0, &root.0, &dst, true).unwrap(), 1);
        assert_eq!(migrate(&root.0, &root.0, &dst, true).unwrap(), 0);
        let saved = store(&dir, false).unwrap();
        assert_eq!(saved.tokens["new"], "a");
        assert_eq!(saved.tokens["kept"], "prior");
        assert!(!saved.tokens.contains_key("beta"));
        assert_eq!(fs::read(file).unwrap(), original);
        assert!(migrate(&root.0, &root.0, &src, true).is_err());
    }
    #[test]
    fn no_ambiguous_aliases_or_cross_profile_import() {
        let (root, src, dst) = fixture();
        let mut other = profile("third", 1);
        other["remoteProfileId"] = json!("other");
        fs::write(
            src.join("profiles/index.json"),
            json!({"profiles":[profile("alpha",1),profile("same",1),other]}).to_string(),
        )
        .unwrap();
        assert_eq!(migrate(&root.0, &root.0, &dst, true).unwrap(), 0);
    }
    #[test]
    fn damaged_source_or_destination_remains_untouched() {
        let (root, src, dst) = fixture();
        for file in [
            src.join("profiles").join(TOKEN_FILE),
            dst.join("profiles").join(TOKEN_FILE),
        ] {
            fs::write(&file, b"broken").unwrap();
            assert!(migrate(&root.0, &root.0, &dst, true).is_err());
            assert_eq!(fs::read(&file).unwrap(), b"broken");
        }
    }
    #[test]
    fn fresh_install_imports_inactive_aliases_from_legacy_path_only_on_request() {
        let (root, src, dst) = fixture();
        let config = root.0.join("config");
        fs::create_dir_all(&config).unwrap();
        fs::rename(src, config.join("BetterAgentTerminal")).unwrap();
        let dir = dst.join("profiles");
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(migrate(&root.0, &config, &dst, false).unwrap(), 3);
        assert!(!dir.exists());
        assert_eq!(migrate(&root.0, &config, &dst, true).unwrap(), 3);
        let saved = index(&dst).unwrap();
        assert_eq!(saved.active_profile_ids, vec!["default"]);
        assert!(saved.profiles.iter().all(|p| p.remote_token.is_none()));
        assert_eq!(saved.profiles.len(), 4);
        assert_eq!(store(&dir, false).unwrap().tokens.len(), 3);
        assert_eq!(migrate(&root.0, &config, &dst, true).unwrap(), 0);
    }
    #[test]
    fn verified_pairing_rechecks_target_and_cannot_destroy_an_existing_store() {
        let (_root, _src, dst) = fixture();
        let mut p = index(&dst).unwrap().profiles[0].clone();
        p.remote_port = Some(1234);
        assert!(pair(&dst, p.clone(), "test-value".into()).is_err());
        p.remote_port = Some(9876);
        pair(&dst, p.clone(), "test-value".into()).unwrap();
        assert!(pair(&dst, p.clone(), "replacement".into()).is_err());
        let file = dst.join("profiles").join(TOKEN_FILE);
        fs::write(&file, b"unreadable").unwrap();
        assert!(pair(&dst, p, "replacement".into()).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"unreadable");
    }
    #[cfg(unix)]
    #[test]
    fn never_follows_a_link_to_another_store() {
        let (root, src, dst) = fixture();
        let file = src.join("profiles").join(TOKEN_FILE);
        fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(dst.join("profiles").join(TOKEN_FILE), file).unwrap();
        assert!(migrate(&root.0, &root.0, &dst, true).is_err());
    }
}
