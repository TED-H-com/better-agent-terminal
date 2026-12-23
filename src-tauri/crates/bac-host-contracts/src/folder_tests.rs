use super::settle;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "bac-folder-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn bac(&self) -> PathBuf {
        self.0.join("bac")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn set_mode(path: &Path, mode: u32) {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}
fn mode(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}
fn refused(result: io::Result<bool>) -> bool {
    matches!(result, Err(e) if e.kind() == io::ErrorKind::PermissionDenied)
}

#[test]
fn a_missing_folder_is_not_created() {
    let scratch = Scratch::new();
    assert!(!settle(&scratch.bac()).unwrap());
    assert!(fs::symlink_metadata(scratch.bac()).is_err());
}

#[test]
fn a_folder_of_this_account_that_others_can_write_to_is_made_private() {
    for loose in [0o775, 0o777, 0o730, 0o702] {
        let scratch = Scratch::new();
        fs::create_dir(scratch.bac()).unwrap();
        fs::write(scratch.bac().join("kept"), "kept").unwrap();
        set_mode(&scratch.bac(), loose);
        assert!(settle(&scratch.bac()).unwrap(), "{loose:o}");
        assert_eq!(mode(&scratch.bac()), 0o700, "{loose:o}");
        assert_eq!(
            fs::read_to_string(scratch.bac().join("kept")).unwrap(),
            "kept"
        );
    }
}

#[test]
fn a_folder_that_others_cannot_write_to_keeps_its_mode() {
    for kept in [0o700, 0o755, 0o750, 0o705] {
        let scratch = Scratch::new();
        fs::create_dir(scratch.bac()).unwrap();
        set_mode(&scratch.bac(), kept);
        assert!(settle(&scratch.bac()).unwrap(), "{kept:o}");
        assert_eq!(mode(&scratch.bac()), kept, "{kept:o}");
    }
}

#[test]
fn a_link_to_a_folder_is_refused_and_its_target_keeps_its_mode() {
    let scratch = Scratch::new();
    let elsewhere = scratch.0.join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    set_mode(&elsewhere, 0o775);
    symlink(&elsewhere, scratch.bac()).unwrap();
    assert!(refused(settle(&scratch.bac())));
    assert_eq!(mode(&elsewhere), 0o775);
    // A link that leads nowhere is refused as well, not taken for a missing folder.
    let scratch = Scratch::new();
    symlink(scratch.0.join("nowhere"), scratch.bac()).unwrap();
    assert!(refused(settle(&scratch.bac())));
}

#[test]
fn a_file_with_the_folders_name_is_refused_and_keeps_its_mode() {
    let scratch = Scratch::new();
    fs::write(scratch.bac(), "plain").unwrap();
    set_mode(&scratch.bac(), 0o666);
    assert!(refused(settle(&scratch.bac())));
    assert_eq!(mode(&scratch.bac()), 0o666);
}
