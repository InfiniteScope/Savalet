use std::{fs, path::Path};

pub fn read(path: &Path) -> String {
    match fs::read_to_string(path).as_deref() {
        Ok("manual") => "manual",
        #[cfg(windows)]
        Ok("download") => "download",
        _ => "check",
    }
    .into()
}

pub fn write(path: &Path, mode: &str) -> Result<(), &'static str> {
    let error = "不能保存更新偏好";
    fs::create_dir_all(path.parent().ok_or(error)?).map_err(|_| error)?;
    fs::write(path, mode).map_err(|_| error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_mode_on_first_launch_even_before_data_directory_exists() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let path = root.join("dev/update-mode");
        assert_eq!(read(&path), "check");
        for mode in ["manual", "check", "download"] {
            write(&path, mode).unwrap();
            let expected = if mode == "download" && !cfg!(windows) {
                "check"
            } else {
                mode
            };
            assert_eq!(read(&path), expected);
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(root.join("dev")).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
