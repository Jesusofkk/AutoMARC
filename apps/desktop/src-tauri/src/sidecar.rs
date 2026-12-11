use std::{io, num::NonZeroU16, sync::Mutex, time::Duration};

use tauri::{async_runtime, AppHandle};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tokio::{sync::watch, time};

use crate::security::{self, Credentials, LOOPBACK, TAURI_ORIGIN, TOKEN_HEADER};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(1);
const PROBE_INTERVAL: Duration = Duration::from_millis(100);

pub struct Sidecar(Mutex<Process>);

struct Process {
    child: Option<CommandChild>,
    exited: watch::Receiver<bool>,
}

impl Sidecar {
    pub fn stop(&self) {
        self.0.lock().unwrap_or_else(|err| err.into_inner()).stop();
    }
}

impl Process {
    fn stop(&mut self) {
        let Some(child) = self.child.take() else {
            return;
        };

        #[cfg(unix)]
        {
            use nix::{sys::signal, unistd::Pid};

            // O bootloader e o servidor do PyInstaller pertencem ao mesmo grupo.
            if !*self.exited.borrow() {
                let pid = Pid::from_raw(child.pid() as i32);
                if signal::killpg(pid, signal::Signal::SIGTERM).is_ok() {
                    async_runtime::block_on(async {
                        let _ = time::timeout(
                            Duration::from_secs(3),
                            self.exited.wait_for(|exited| *exited),
                        )
                        .await;
                    });
                }
            }
        }

        // No Windows, o Job Object encerra também os processos filhos do bootloader.
        if child.kill().is_err() && !*self.exited.borrow() {
            eprintln!("Falha ao encerrar o processo do sidecar local.");
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // A saída normal usa stop; a proteção do plugin cobre falhas durante a inicialização.
        drop(self.child.take());
    }
}

pub fn start(app: &AppHandle) -> io::Result<(Sidecar, Credentials)> {
    let token = security::generate_token()?;
    let dev_origin = if tauri::is_dev() { "1" } else { "0" };
    let (mut events, child) = app
        .shell()
        .sidecar("backend")
        .map_err(|_| io::Error::other("Executável do sidecar local não localizado."))?
        .env("MARC_SCANNER_LOCAL_TOKEN", &token)
        .env("MARC_SCANNER_DEV_ORIGIN", dev_origin)
        .set_process_group(true)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| io::Error::other("Não foi possível iniciar o executável do sidecar local."))?;

    let (ended, exited) = watch::channel(false);
    let process = Process { child: Some(child), exited };
    let port = async_runtime::block_on(async {
        time::timeout(STARTUP_TIMEOUT, async {
            let port = loop {
                match events.recv().await {
                    Some(CommandEvent::Stdout(line)) => {
                        break security::startup_port(&line).map_err(|_| {
                            io::Error::other("O sidecar local anunciou uma porta inválida.")
                        })?;
                    }
                    Some(CommandEvent::Error(_) | CommandEvent::Terminated(_)) | None => {
                        return Err(io::Error::other("O sidecar local encerrou antes de iniciar."));
                    }
                    _ => {}
                }
            };

            async_runtime::spawn(async move {
                while let Some(event) = events.recv().await {
                    if let CommandEvent::Terminated(_) = event {
                        let _ = ended.send(true);
                        return;
                    }
                }
                let _ = ended.send(true);
            });

            let mut exited = process.exited.clone();
            let ready = wait_for_health(port, &token, &mut exited).await;
            ready.map(|()| port)
        })
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Tempo esgotado ao iniciar o sidecar local."))?
    })?;

    Ok((Sidecar(Mutex::new(process)), Credentials { port, token }))
}

async fn wait_for_health(
    port: NonZeroU16,
    token: &str,
    exited: &mut watch::Receiver<bool>,
) -> io::Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PROBE_TIMEOUT)
        .build()
        .map_err(|_| io::Error::other("Falha ao configurar a verificação do sidecar local."))?;
    let url = format!("http://{LOOPBACK}:{port}/health");

    // O servidor já possui o socket quando anuncia a porta, mas o FastAPI pode estar iniciando.
    while !*exited.borrow_and_update() {
        if let Ok(response) = client
            .get(&url)
            .header(reqwest::header::ORIGIN, TAURI_ORIGIN)
            .header(TOKEN_HEADER, token)
            .send()
            .await
        {
            match response.status() {
                reqwest::StatusCode::OK => return Ok(()),
                reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN => {
                    return Err(io::Error::other("O sidecar local recusou as credenciais da sessão."));
                }
                _ => {}
            }
        }
        time::sleep(PROBE_INTERVAL).await;
    }

    Err(io::Error::other("O sidecar local encerrou durante a inicialização."))
}
