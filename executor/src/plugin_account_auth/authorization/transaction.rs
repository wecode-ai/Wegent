//! Owned migration state keeps blocking filesystem transactions off async workers.
use super::*;

#[derive(Clone)]
pub(in crate::plugin_account_auth) struct MigrationState {
    home: PathBuf,
    scope: Option<Value>,
    package: PreparedPackage,
    root: PathBuf,
    generation: String,
    pub(in crate::plugin_account_auth) logged_out: bool,
    pub(in crate::plugin_account_auth) context: Option<Value>,
}

impl MigrationState {
    pub(in crate::plugin_account_auth) async fn load(
        home: &Path,
        scope: Option<Value>,
        package: &PreparedPackage,
        root: &Path,
    ) -> Result<Self, AuthError> {
        let mut state = Self {
            home: home.into(),
            scope,
            package: package.clone(),
            root: root.into(),
            generation: String::new(),
            logged_out: false,
            context: None,
        };
        let Some(path) = state.target()? else {
            return Ok(state);
        };
        // Pin the source and its generation together, before export or enrollment.
        blocking_target(path.clone(), move || {
            let lock = lock_attempt(&path)?;
            if let Some(scope) = &state.scope {
                state.logged_out = crate::plugin_account_auth::local_lifecycle::logged_out(
                    &directory(&state.home, scope),
                    state.package.installed_plugin_id,
                    &state.package.connector_slug,
                )?;
            }
            state.context = for_package(&path, &state.package)?;
            state.generation = current_generation(&lock)?;
            Ok(state)
        })
        .await
    }

    fn target(&self) -> Result<Option<PathBuf>, AuthError> {
        self.scope
            .as_ref()
            .map(|scope| {
                Ok(directory(&self.home, scope)
                    .join("attempts")
                    .join(target_name(
                        self.package.installed_plugin_id,
                        &self.package.connector_slug,
                    )?))
            })
            .transpose()
    }

    async fn run(
        &self,
        work: impl FnOnce(Self) -> Result<(), AuthError> + Send + 'static,
    ) -> Result<(), AuthError> {
        let state = self.clone();
        if let Some(path) = self.target()? {
            blocking_target(path, move || work(state)).await
        } else {
            blocking(move || work(state)).await
        }
    }

    pub(in crate::plugin_account_auth) async fn sending(&self) -> Result<(), AuthError> {
        self.run(|state| {
            sending_credentials(
                &state.home,
                state.scope,
                &state.package,
                state.context.as_ref(),
            )
        })
        .await
    }

    /// Called only after the backend atomically retires this unstaged intent.
    pub(in crate::plugin_account_auth) async fn rejected_export(
        &self,
        error: AuthError,
    ) -> Result<(), AuthError> {
        self.run(move |state| {
            export_rejected(
                &state.home,
                state.scope,
                &state.package,
                state.context.as_ref(),
                error,
            )
        })
        .await
    }

    pub(in crate::plugin_account_auth) async fn activate(
        &self,
        connection: &ConnectionMetadata,
    ) -> Result<(), AuthError> {
        let connection = connection.clone();
        self.run(move |state| {
            activate(
                &state.home,
                state.scope,
                &state.package,
                &connection,
                &state.root,
                state.context.as_ref(),
                &state.generation,
            )
        })
        .await
    }

    pub(in crate::plugin_account_auth) async fn aborted(&self) -> Result<(), AuthError> {
        self.run(|state| {
            transfer_aborted(
                &state.home,
                state.scope,
                &state.package,
                state.context.as_ref(),
            )
        })
        .await
    }
}
