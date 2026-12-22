//! JSON persistence that survives crashes and power loss.
//!
//! Writes go to a temporary file, are synced and then renamed into place, and
//! the previous good version is kept as `<name>.json.bak`. A file that no longer
//! parses is set aside as `<name>.json.corrupt` and the backup is used instead,
//! so a damaged file can never silently wipe someone's servers.

use serde::de::IgnoredAny;
use serde::Serialize;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::Mutex;

/// Serializes writers: two saves in flight must not share one temporary file.
static WRITE: Mutex<()> = Mutex::new(());

#[derive(Serialize, Debug, PartialEq, Eq, Default)]
pub struct Loaded {
    pub data: Option<String>,
    /// The main file was damaged or missing and the backup was used.
    pub recovered: bool,
}

fn is_json(s: &str) -> bool {
    serde_json::from_str::<IgnoredAny>(s).is_ok()
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() < 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn read(dir: &Path, name: &str) -> Result<Loaded, String> {
    if !valid_name(name) {
        return Err("invalid store name".into());
    }
    let path = dir.join(format!("{name}.json"));
    match fs::read(&path) {
        Ok(bytes) => {
            if let Some(s) = String::from_utf8(bytes).ok().filter(|s| is_json(s)) {
                return Ok(Loaded { data: Some(s), recovered: false });
            }
            let _ = fs::rename(&path, path.with_extension("json.corrupt"));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let backup = fs::read_to_string(path.with_extension("json.bak")).ok().filter(|s| is_json(s));
    Ok(Loaded { recovered: backup.is_some(), data: backup })
}

pub fn write(dir: &Path, name: &str, data: &str) -> Result<(), String> {
    if !valid_name(name) {
        return Err("invalid store name".into());
    }
    let _guard = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(format!("{name}.json"));
    let tmp = dir.join(format!("{name}.json.tmp"));
    let mut file = File::create(&tmp).map_err(|e| e.to_string())?;
    file.write_all(data.as_bytes()).and_then(|_| file.sync_all()).map_err(|e| e.to_string())?;
    drop(file);
    // Only a good file may replace the backup.
    if fs::read_to_string(&path).is_ok_and(|s| is_json(&s)) {
        let _ = fs::copy(&path, path.with_extension("json.bak"));
    }
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("tachyon-store-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn round_trips() {
        let d = dir("rt");
        assert_eq!(read(&d, "data").unwrap(), Loaded::default());
        write(&d, "data", "{\"a\":1}").unwrap();
        write(&d, "data", "{\"a\":2}").unwrap();
        assert_eq!(read(&d, "data").unwrap(), Loaded { data: Some("{\"a\":2}".into()), recovered: false });
    }

    #[test]
    fn damaged_file_falls_back_to_backup_and_keeps_it() {
        let d = dir("bad");
        write(&d, "data", "{\"a\":1}").unwrap();
        write(&d, "data", "{\"a\":2}").unwrap();
        fs::write(d.join("data.json"), "{\"a\":").unwrap(); // truncated by a crash
        assert_eq!(read(&d, "data").unwrap(), Loaded { data: Some("{\"a\":1}".into()), recovered: true });
        assert!(d.join("data.json.corrupt").exists());

        // Saving over a damaged file must not overwrite the good backup with it.
        fs::write(d.join("data.json"), "").unwrap();
        write(&d, "data", "{\"a\":3}").unwrap();
        assert_eq!(fs::read_to_string(d.join("data.json.bak")).unwrap(), "{\"a\":1}");
    }

    #[test]
    fn rejects_path_tricks() {
        let d = dir("name");
        for n in ["", "../x", "a/b", "a.b"] {
            assert!(read(&d, n).is_err());
            assert!(write(&d, n, "{}").is_err());
        }
    }
}
