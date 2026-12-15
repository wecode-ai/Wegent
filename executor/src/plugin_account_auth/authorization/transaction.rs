//! Owned migration state keeps blocking filesystem transactions off async workers.
use super::*;

#[derive(Clone)]
pub(in crate::plugin_account_auth) struct MigrationState {
    home: PathBuf,
    scope: Option<Value>,
    package: PreparedPackage,
    root: PathBuf,
    pub(in crate::plugin_account_auth) context: Option<Value>,
}

impl MigrationState {
    pub(in crate::plugin_account_auth) async fn load(
        home: &Path,
        scope: Option<Value>,
        package: &PreparedPackage,
        root: &Path,
    ) -> Result<Self, AuthError> {
        let state = Self {
            home: home.into(),
            scope,
            package: package.clone(),
            root: root.into(),
            context: None,
        };
        blocking(move || {
            let mut state = state;
            state.context = for_package(&state.home, state.scope.clone(), &state.package)?;
            Ok(state)
        })
        .await
    }

    async fn run(
        &self,
        work: impl FnOnce(Self) -> Result<(), AuthError> + Send + 'static,
    ) -> Result<(), AuthError> {
        let state = self.clone();
        let target = state
            .scope
            .as_ref()
            .map(|scope| {
                Ok(directory(&state.home, scope)
                    .join("attempts")
                    .join(target_name(
                        state.package.installed_plugin_id,
                        &state.package.connector_slug,
                    )?))
            })
            .transpose()?;
        if let Some(path) = target {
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
