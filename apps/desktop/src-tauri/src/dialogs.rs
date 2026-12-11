use std::{
    ffi::OsStr,
    io::Write,
    path::{Component, Path, PathBuf},
};

use serde::Deserialize;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FormatoExportacao {
    Mrc,
    Xml,
    Mrk,
}

impl FormatoExportacao {
    fn extension(self) -> &'static str {
        match self {
            Self::Mrc => "mrc",
            Self::Xml => "xml",
            Self::Mrk => "mrk",
        }
    }

    fn filter(self) -> &'static str {
        match self {
            Self::Mrc => "MARC 21 (ISO 2709)",
            Self::Xml => "MARCXML",
            Self::Mrk => "MARC legível",
        }
    }

    fn validate(self, content: &[u8]) -> Result<(), String> {
        std::str::from_utf8(content).map_err(|_| "A exportação deve estar em UTF-8.")?;
        if matches!(self, Self::Mrc) {
            validate_mrc(content)?;
        }
        Ok(())
    }
}

fn validate_mrc(mut content: &[u8]) -> Result<(), String> {
    while !content.is_empty() {
        let leader = content.get(..24).ok_or("Líder MARC incompleto.")?;
        if leader[9] != b'a' {
            return Err("Converta o registro MARC para UTF-8 pelo sidecar antes de salvar.".into());
        }
        let length = std::str::from_utf8(&leader[..5])
            .ok()
            .filter(|value| value.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|length| *length >= 25 && *length <= content.len())
            .ok_or("Comprimento de registro MARC inválido.")?;
        if content[length - 1] != 0x1d {
            return Err("Terminador de registro MARC inválido.".into());
        }
        content = &content[length..];
    }
    Ok(())
}

fn valid_name(name: &str) -> bool {
    let mut components = Path::new(name).components();
    !name.is_empty()
        && !name.contains(['/', '\\', ':'])
        && matches!(components.next(), Some(Component::Normal(_)))
        && components.next().is_none()
}

fn destination(mut path: PathBuf, extension: &str) -> Result<(PathBuf, bool), String> {
    match path.extension() {
        Some(value) if value.eq_ignore_ascii_case(OsStr::new(extension)) => Ok((path, true)),
        Some(_) => Err(format!("Selecione um arquivo com extensão .{extension}.")),
        None => {
            path.set_extension(extension);
            Ok((path, false))
        }
    }
}

fn write_export(path: &Path, overwrite: bool, content: &[u8]) -> Result<(), String> {
    let directory = path.parent().ok_or("Diretório de destino inválido.")?;
    let mut file = tempfile::NamedTempFile::new_in(directory)
        .map_err(|_| "Não foi possível criar o arquivo de exportação.")?;
    file.write_all(content)
        .and_then(|()| file.as_file().sync_all())
        .map_err(|_| "Não foi possível gravar a exportação.")?;
    if overwrite {
        file.persist(path)
    } else {
        // Se a extensão foi acrescentada, o destino final não foi confirmado no diálogo.
        file.persist_noclobber(path)
    }
    .map_err(|error| match error.error.kind() {
        std::io::ErrorKind::AlreadyExists => "O arquivo já existe. Confirme a substituição pelo nome completo.".to_owned(),
        _ => "Não foi possível salvar a exportação no destino selecionado.".to_owned(),
    })?;
    Ok(())
}

#[tauri::command]
pub async fn salvar_exportacao(
    app: AppHandle,
    formato: FormatoExportacao,
    nome: String,
    conteudo: Vec<u8>,
) -> Result<bool, String> {
    if !valid_name(&nome) {
        return Err("Nome de exportação inválido.".into());
    }
    formato.validate(&conteudo)?;
    let extension = formato.extension();
    let (filename, _) = destination(PathBuf::from(nome), extension)?;

    tauri::async_runtime::spawn_blocking(move || {
        let selected = app
            .dialog()
            .file()
            .set_title("Salvar exportação MARC")
            .set_file_name(filename.to_string_lossy())
            .add_filter(formato.filter(), &[extension])
            .blocking_save_file();
        let Some(selected) = selected else {
            return Ok(false);
        };
        let path = selected.into_path().map_err(|_| "Selecione um caminho no sistema de arquivos.")?;
        let (path, overwrite) = destination(path, extension)?;
        write_export(&path, overwrite, &conteudo)?;
        Ok(true)
    })
    .await
    .map_err(|_| "Falha ao concluir o diálogo de exportação.")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seleciona_apenas_extensao_do_formato() {
        assert!(!valid_name("../lote.xml"));
        assert!(!valid_name(r"C:\lote.xml"));
        assert!(valid_name("lote.xml"));
        assert_eq!(destination("lote".into(), "mrk").unwrap(), ("lote.mrk".into(), false));
        assert_eq!(destination("lote.MRC".into(), "mrc").unwrap(), ("lote.MRC".into(), true));
        assert!(destination("lote.mrk".into(), "xml").is_err());
    }

    #[test]
    fn rejeita_registro_sem_marcador_utf8_no_lider() {
        let mut record = *b"00026nam a2200025 i 4500\x1e\x1d";
        assert!(FormatoExportacao::Mrc.validate(&record).is_ok());
        record[9] = b' ';
        assert!(FormatoExportacao::Mrc.validate(&record).is_err());
        assert!(FormatoExportacao::Xml.validate(&[0xff]).is_err());
    }

    #[test]
    fn preserva_arquivo_sem_confirmacao_de_sobrescrita() {
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("lote.mrk");
        write_export(&output, false, b"inicial").unwrap();
        assert!(write_export(&output, false, b"alterado").is_err());
        assert_eq!(std::fs::read(&output).unwrap(), b"inicial");
        write_export(&output, true, b"confirmado").unwrap();
        assert_eq!(std::fs::read(&output).unwrap(), b"confirmado");
    }
}
