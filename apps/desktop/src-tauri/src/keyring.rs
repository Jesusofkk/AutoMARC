use ::keyring::{Entry, Error};
use serde::Deserialize;
use zeroize::Zeroizing;

const SERVICE: &str = "br.marcscanner.desktop.vlm";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProvedorVlm {
    Gemini,
    OpenAiCompativel,
}

impl ProvedorVlm {
    fn account(self) -> &'static str {
        match self {
            Self::Gemini => "gemini",
            Self::OpenAiCompativel => "openai-compatible",
        }
    }
}

/// Acesso nativo às credenciais VLM no cofre do sistema operacional.
pub struct CofreVlm(Entry);

impl CofreVlm {
    pub fn abrir(provider: ProvedorVlm) -> Result<Self, String> {
        Entry::new(SERVICE, provider.account())
            .map(Self)
            .map_err(|_| "Não foi possível acessar o cofre de credenciais do sistema.".into())
    }

    pub fn gravar(&self, key: Zeroizing<String>) -> Result<(), String> {
        let value = key.as_str().trim();
        if value.is_empty() || value.chars().any(char::is_control) {
            return Err("Informe uma chave VLM válida.".into());
        }
        self.0
            .set_password(value)
            .map_err(|_| "Não foi possível armazenar a chave VLM no cofre do sistema.".into())
    }

    pub fn ler(&self) -> Result<Option<Zeroizing<String>>, String> {
        match self.0.get_password() {
            Ok(key) => Ok(Some(Zeroizing::new(key))),
            Err(Error::NoEntry) => Ok(None),
            Err(_) => Err("Não foi possível consultar a chave VLM no cofre do sistema.".into()),
        }
    }

    pub fn remover(&self) -> Result<(), String> {
        match self.0.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(_) => Err("Não foi possível remover a chave VLM do cofre do sistema.".into()),
        }
    }
}

#[tauri::command]
pub async fn chave_vlm_configurada(provedor: ProvedorVlm) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(CofreVlm::abrir(provedor)?.ler()?.is_some())
    })
    .await
    .map_err(|_| "Falha ao consultar o cofre de credenciais do sistema.")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grava_consulta_e_remove_credencial() {
        let store = CofreVlm(Entry::new_with_credential(Box::new(
            ::keyring::mock::MockCredential::default(),
        )));
        assert!(store.ler().unwrap().is_none());
        assert!(store.gravar(Zeroizing::new("\n".into())).is_err());
        store.gravar(Zeroizing::new(" chave-de-teste ".into())).unwrap();
        assert_eq!(store.ler().unwrap().unwrap().as_str(), "chave-de-teste");
        store.remover().unwrap();
        store.remover().unwrap();
        assert!(store.ler().unwrap().is_none());
    }
}
