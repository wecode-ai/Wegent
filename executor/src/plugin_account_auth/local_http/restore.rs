//! Preserve local login reservations only when the stored desktop session is confirmed.
use super::*;

impl LocalAuthContext {
    pub(crate) fn clear(&self, restoring: Option<PluginAccountScope>) {
        if let Ok(mut state) = self.state.lock() {
            state.restoring = restoring;
            state.session = None;
            state.socket = None;
            state.generation += 1;
            state.socket_generation += 1;
            state.change_owner();
            self.session_changes.send_replace(());
        }
    }

    pub(super) fn completes_restore(&self, state: &mut State, session: Option<&Session>) -> bool {
        // A server without native sessions can still register the same desktop
        // over its socket. No native credential was removed in that case.
        let Some(session) = session else {
            return state.restoring.is_some() && state.session.is_none() && !state.remote;
        };
        let Some(scope) = state.restoring.take() else {
            return false;
        };
        let Ok(connection) = self.connection.lock() else {
            return false;
        };
        state.session.is_none()
            && !state.remote
            && session.bound_to(connection.as_ref())
            && session.backend_url == scope.backend_url
            && connection.as_ref().and_then(|c| c.authenticated_user_id) == Some(scope.user_id)
            && session
                .native_owner()
                .is_some_and(|(id, _, _)| id == scope.user_id)
    }
}
