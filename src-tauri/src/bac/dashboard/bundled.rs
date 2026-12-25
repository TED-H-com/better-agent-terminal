//! An optional managed Central travels with the desktop build. Only the digest
//! compiled into this executable can opt in. A saved user choice takes priority.
use super::window::linked;
use sha2::{Digest, Sha256};
use std::{fs, io, path::PathBuf};

pub(super) fn resolve(root: PathBuf, expected: &str) -> Result<PathBuf, ()> {
    let path = root.join(if cfg!(windows) {
        "batc-managed-runtime.exe"
    } else {
        "batc-managed-runtime"
    });
    let meta = fs::symlink_metadata(&path).map_err(|_| ())?;
    if !path.is_absolute() || linked(&meta) || !meta.is_file() || meta.len() > 512 * 1024 * 1024 {
        return Err(());
    }
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(&path).map_err(|_| ())?, &mut hash).map_err(|_| ())?;
    if format!("{:x}", hash.finalize()) != expected {
        return Err(());
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_central_must_match_the_build() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_owned();
        let name = if cfg!(windows) {
            "batc-managed-runtime.exe"
        } else {
            "batc-managed-runtime"
        };
        let path = root.join(name);
        let digest = format!("{:x}", Sha256::digest(b"test runtime"));
        assert!(resolve(root.clone(), &digest).is_err());
        fs::write(&path, b"test runtime").unwrap();
        assert_eq!(resolve(root.clone(), &digest).unwrap(), path);
        fs::write(&path, b"changed").unwrap();
        assert!(resolve(root.clone(), &digest).is_err());
        #[cfg(unix)]
        {
            let other = root.join("other");
            fs::write(&other, b"test runtime").unwrap();
            fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(other, &path).unwrap();
            assert!(resolve(root, &digest).is_err());
        }
    }
}
