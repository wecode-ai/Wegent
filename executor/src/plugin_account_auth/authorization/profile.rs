//! The ordinary CLI profile can be shared by different signed-in owners.
//! Keep this lease separate from the owner-scoped enrollment/binding generation.
use super::*;

pub(crate) struct Profile {
    file: FileLease,
    _target: io::TargetLease,
    pub(crate) generation: String,
}

impl Profile {
    pub(crate) async fn acquire(slug: &str, login: bool) -> Result<Self, AuthError> {
        let home = super::super::broker::runtime_home()
            .unwrap_or_else(crate::config::paths::executor_home);
        let path = home
            .join("plugin-auth/profiles")
            .join(format!("{:x}", Sha256::digest(slug.as_bytes())));
        // A slow CLI must never occupy the shared blocking pool while other
        // requests for this profile wait for it.
        let target = io::target(path.clone()).await?;
        blocking(move || {
            let file = open_lock(&path)?;
            file.try_lock_exclusive()
                .map_err(|_| AuthError("plugin_auth_source_busy"))?;
            let lease = FileLease(file);
            // Only explicit logout requires a durable marker. A fresh login
            // invalidates any old marker before the CLI can mutate credentials.
            let generation = if login {
                invalidate(&lease)?;
                String::new()
            } else {
                current_generation(&lease)?
            };
            Ok(Self {
                file: lease,
                _target: target,
                generation,
            })
        })
        .await
    }

    pub(crate) async fn confirm_reuse(
        self,
        scope: AuthorizationScope,
        ticket: tokio::sync::watch::Receiver<()>,
    ) -> Result<Self, AuthError> {
        blocking(move || {
            scope.ensure_current()?;
            if ticket.has_changed().is_err() {
                return Err(AuthError("plugin_auth_execution_cancelled"));
            }
            invalidate(&self.file)?;
            Ok(self)
        })
        .await
    }
}

fn invalidate(lease: &FileLease) -> Result<(), AuthError> {
    let unavailable = AuthError("plugin_auth_source_unavailable");
    if lease.0.metadata().map_err(|_| unavailable)?.len() != 0 {
        lease.0.set_len(0).map_err(|_| unavailable)?;
    }
    Ok(())
}
