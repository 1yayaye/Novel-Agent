use thiserror::Error;

/// Maximum byte length supported by Windows Credential Manager `CRED_MAX_CREDENTIAL_BLOB_SIZE`.
const MAX_SECRET_BYTES: usize = 2560;
const MAX_KEY_CHARS: usize = 256;

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("secret key must not be empty or exceed {MAX_KEY_CHARS} characters")]
    InvalidKey,
    #[error("secret key contains unsupported characters")]
    UnsupportedKeyCharacters,
    #[error("secret value exceeds maximum {MAX_SECRET_BYTES} bytes")]
    ValueTooLarge,
    #[error("stored credential is not valid UTF-8")]
    InvalidUtf8,
    #[error("OS credential store error (code {code}): {message}")]
    Os { code: u32, message: String },
    #[cfg_attr(windows, allow(dead_code))]
    #[error("credential storage is only supported on Windows")]
    UnsupportedPlatform,
}

/// Abstracts OS-backed encrypted secret persistence without exposing storage details.
#[derive(Debug, Clone)]
pub struct SecretStore {
    namespace: String,
}

impl Default for SecretStore {
    fn default() -> Self {
        Self::new("NovelAgent")
    }
}

impl SecretStore {
    pub fn new(namespace: impl Into<String>) -> Self {
        Self {
            namespace: namespace.into(),
        }
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), SecretError> {
        let target = self.format_target(key)?;
        let bytes = value.as_bytes();
        if bytes.len() > MAX_SECRET_BYTES {
            return Err(SecretError::ValueTooLarge);
        }
        platform::write(&target, bytes)
    }

    pub fn get(&self, key: &str) -> Result<Option<String>, SecretError> {
        let target = self.format_target(key)?;
        match platform::read(&target)? {
            Some(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| SecretError::InvalidUtf8),
            None => Ok(None),
        }
    }

    pub fn delete(&self, key: &str) -> Result<(), SecretError> {
        let target = self.format_target(key)?;
        platform::delete(&target)
    }

    fn format_target(&self, key: &str) -> Result<String, SecretError> {
        if key.is_empty() || key.chars().count() > MAX_KEY_CHARS {
            return Err(SecretError::InvalidKey);
        }
        if key.chars().any(|ch| ch.is_control() || ch == '\0') {
            return Err(SecretError::UnsupportedKeyCharacters);
        }
        Ok(format!("{}/{key}", self.namespace))
    }
}

#[cfg(windows)]
mod platform {
    use std::ptr;
    use std::slice;

    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND, FILETIME};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    use super::SecretError;

    fn to_wide_null(input: &str) -> Vec<u16> {
        input.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn last_os_error(context: &str) -> SecretError {
        let err = std::io::Error::last_os_error();
        let code = err.raw_os_error().unwrap_or(0) as u32;
        SecretError::Os {
            code,
            message: format!("{context}: {err}"),
        }
    }

    pub(super) fn write(target: &str, value: &[u8]) -> Result<(), SecretError> {
        let mut wide_target = to_wide_null(target);
        let mut blob = value.to_vec();
        let blob_ptr = if blob.is_empty() {
            ptr::null_mut()
        } else {
            blob.as_mut_ptr()
        };

        let mut credential = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: wide_target.as_mut_ptr(),
            Comment: ptr::null_mut(),
            LastWritten: FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob_ptr,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: ptr::null_mut(),
            TargetAlias: ptr::null_mut(),
            UserName: ptr::null_mut(),
        };

        // SAFETY: `wide_target` is null-terminated UTF-16 and `blob` stays alive across the call.
        let ok = unsafe { CredWriteW(&mut credential, 0) };
        if ok == 0 {
            return Err(last_os_error("CredWriteW failed"));
        }
        Ok(())
    }

    pub(super) fn read(target: &str) -> Result<Option<Vec<u8>>, SecretError> {
        let wide_target = to_wide_null(target);
        let mut cred_ptr: *mut CREDENTIALW = ptr::null_mut();

        // SAFETY: `wide_target` is null-terminated UTF-16; `cred_ptr` receives a buffer freed via `CredFree`.
        let ok = unsafe { CredReadW(wide_target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) };
        if ok == 0 {
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(last_os_error("CredReadW failed"));
        }

        // SAFETY: `cred_ptr` is non-null on success and owned until `CredFree`.
        let bytes = unsafe {
            let cred = &*cred_ptr;
            let data = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                Vec::new()
            } else {
                slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
                    .to_vec()
            };
            CredFree(cred_ptr.cast());
            data
        };

        Ok(Some(bytes))
    }

    pub(super) fn delete(target: &str) -> Result<(), SecretError> {
        let wide_target = to_wide_null(target);
        // SAFETY: `wide_target` is null-terminated UTF-16.
        let ok = unsafe { CredDeleteW(wide_target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(());
            }
            return Err(last_os_error("CredDeleteW failed"));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod platform {
    use super::SecretError;

    pub(super) fn write(_target: &str, _value: &[u8]) -> Result<(), SecretError> {
        Err(SecretError::UnsupportedPlatform)
    }

    pub(super) fn read(_target: &str) -> Result<Option<Vec<u8>>, SecretError> {
        Err(SecretError::UnsupportedPlatform)
    }

    pub(super) fn delete(_target: &str) -> Result<(), SecretError> {
        Err(SecretError::UnsupportedPlatform)
    }
}

#[cfg(test)]
mod tests {
    use super::{SecretError, SecretStore, MAX_SECRET_BYTES};

    fn test_store() -> SecretStore {
        let mut nonce = [0u8; 4];
        getrandom::fill(&mut nonce).expect("os rng");
        let suffix = u32::from_ne_bytes(nonce);
        SecretStore::new(format!(
            "NovelAgentTest-{}-{suffix}",
            std::process::id()
        ))
    }

    #[test]
    fn validates_key_and_value_bounds() {
        let store = test_store();
        assert!(matches!(store.set("", "abc"), Err(SecretError::InvalidKey)));
        assert!(matches!(
            store.set("bad\nkey", "abc"),
            Err(SecretError::UnsupportedKeyCharacters)
        ));
        let oversized = "a".repeat(MAX_SECRET_BYTES + 1);
        assert!(matches!(
            store.set("openai_api_key", &oversized),
            Err(SecretError::ValueTooLarge)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn roundtrips_and_deletes_windows_credential() {
        let store = test_store();
        let key = "provider_api_key";

        // Ensure clean starting state
        store.delete(key).expect("initial idempotent delete");
        assert_eq!(store.get(key).expect("missing read"), None);

        store.set(key, "sk-test-secret-123").expect("set secret");
        assert_eq!(
            store.get(key).expect("read secret"),
            Some("sk-test-secret-123".to_string())
        );

        store.set(key, "sk-test-rotated-456").expect("overwrite secret");
        assert_eq!(
            store.get(key).expect("read overwritten secret"),
            Some("sk-test-rotated-456".to_string())
        );

        store.delete(key).expect("delete secret");
        assert_eq!(store.get(key).expect("read after delete"), None);
        store.delete(key).expect("second delete is idempotent");
    }
}
