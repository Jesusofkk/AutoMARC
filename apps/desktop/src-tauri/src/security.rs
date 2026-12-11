use serde::{Deserialize, Serialize};
use std::{fmt::Write, io, net::Ipv4Addr, num::NonZeroU16};
use tauri::Url;

pub const LOOPBACK: Ipv4Addr = Ipv4Addr::LOCALHOST;
pub const TOKEN_HEADER: &str = "X-Local-Token";
pub const TAURI_ORIGIN: &str = "tauri://localhost";
const DEV_ORIGIN: &str = "http://localhost:1420";
const ORIGINS: [&str; 3] = [TAURI_ORIGIN, "http://tauri.localhost", "https://tauri.localhost"];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StartupMessage {
    port: NonZeroU16,
}

#[derive(Serialize)]
pub struct Credentials {
    #[serde(rename = "sidecarPort")]
    pub port: NonZeroU16,
    #[serde(rename = "sidecarToken")]
    pub token: String,
}

pub fn generate_token() -> io::Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("Falha ao gerar o token local."))?;
    let mut token = String::with_capacity(64);
    for byte in bytes {
        write!(token, "{byte:02x}").expect("A escrita em memória deve funcionar.");
    }
    Ok(token)
}

pub fn startup_port(line: &[u8]) -> Result<NonZeroU16, serde_json::Error> {
    serde_json::from_slice::<StartupMessage>(line).map(|message| message.port)
}

fn origin_allowed(origin: &str, development: bool) -> bool {
    ORIGINS.contains(&origin) || (development && origin == DEV_ORIGIN)
}

pub fn allows_navigation(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            let suffix = url.port().map_or_else(String::new, |port| format!(":{port}"));
            let origin = format!("{}://{host}{suffix}", url.scheme());
            origin_allowed(&origin, tauri::is_dev())
        })
}

impl Credentials {
    pub fn initialization_script(&self) -> String {
        let data = serde_json::to_string(self).expect("As credenciais locais são serializáveis.");
        let origins: Vec<_> = ORIGINS
            .into_iter()
            .chain(tauri::is_dev().then_some(DEV_ORIGIN))
            .collect();
        let origins = serde_json::to_string(&origins).expect("As origens locais são serializáveis.");
        format!(
            "if (window.top === window && {origins}.includes(location.protocol + '//'+ location.host)) {{
                Object.defineProperty(window, '__MARC_SCANNER_CONFIG__', {{
                    value: Object.freeze({data}),
                    writable: false,
                    configurable: false
                }});
            }}"
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_tem_256_bits_e_valor_novo() {
        let token = generate_token().unwrap();
        assert_eq!(token.len(), 64);
        assert!(token.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(token, generate_token().unwrap());
    }

    #[test]
    fn porta_so_aceita_protocolo_contratado() {
        assert_eq!(startup_port(b"{\"port\":49201}\r\n").unwrap().get(), 49201);
        for invalid in [
            "{}",
            r#"{"port":0}"#,
            r#"{"port":65536}"#,
            r#"{"port":"49201"}"#,
            r#"{"port":49201,"host":"0.0.0.0"}"#,
        ] {
            assert!(startup_port(invalid.as_bytes()).is_err());
        }
    }

    #[test]
    fn origem_de_desenvolvimento_exige_modo_dev() {
        for origin in ORIGINS {
            assert!(origin_allowed(origin, false));
        }
        assert!(origin_allowed(DEV_ORIGIN, true));
        assert!(!origin_allowed(DEV_ORIGIN, false));
        assert!(!origin_allowed("http://tauri.localhost.exemplo.com", true));
        assert!(!origin_allowed("http://127.0.0.1:1420", true));
    }
}
