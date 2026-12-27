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
pub fn migrate(data: &Path, suite: &Path, apply: bool) -> io::Result<usize> {
    let _lock = profile_index_guard();
    if suite != data.join("com.tedh.bat-suite") {
        return Err(invalid());
    }
    let source = [
        "org.tonyq.better-agent-terminal",
        "com.tonyq.better-agent-terminal",
    ]
    .into_iter()
    .map(|name| data.join(name))
    .find(|root| root.join("profiles").join(TOKEN_FILE).is_file());
    let Some(source) = source else { return Ok(0) };
    let old = index(&source)?;
    let new = index(suite)?;
    let dir = suite.join("profiles");
    let mut dest = store(&dir, false)?;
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
    let src_dir = source.join("profiles");
    regular(&src_dir.join(TOKEN_FILE), false)?;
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
        assert_eq!(migrate(&root.0, &dst, false).unwrap(), 1);
        assert_eq!(store(&dir, false).unwrap().tokens.len(), 1);
        assert_eq!(migrate(&root.0, &dst, true).unwrap(), 1);
        assert_eq!(migrate(&root.0, &dst, true).unwrap(), 0);
        let saved = store(&dir, false).unwrap();
        assert_eq!(saved.tokens["new"], "a");
        assert_eq!(saved.tokens["kept"], "prior");
        assert!(!saved.tokens.contains_key("beta"));
        assert_eq!(fs::read(file).unwrap(), original);
        assert!(migrate(&root.0, &src, true).is_err());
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
        assert_eq!(migrate(&root.0, &dst, true).unwrap(), 0);
    }
    #[test]
    fn damaged_source_or_destination_remains_untouched() {
        let (root, src, dst) = fixture();
        for file in [
            src.join("profiles").join(TOKEN_FILE),
            dst.join("profiles").join(TOKEN_FILE),
        ] {
            fs::write(&file, b"broken").unwrap();
            assert!(migrate(&root.0, &dst, true).is_err());
            assert_eq!(fs::read(&file).unwrap(), b"broken");
        }
    }
    #[cfg(unix)]
    #[test]
    fn never_follows_a_link_to_another_store() {
        let (root, src, dst) = fixture();
        let file = src.join("profiles").join(TOKEN_FILE);
        fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(dst.join("profiles").join(TOKEN_FILE), file).unwrap();
        assert!(migrate(&root.0, &dst, true).is_err());
    }
}
