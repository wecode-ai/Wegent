//! Retained authentication services and new-user initialization dependencies.
use std::sync::Arc;

/// Shared token issuance and provisioning inputs for web and CLI login.
pub struct LoginResources {
    pub mysql: brz_mysql::MysqlService,
    pub auth: wegent_backend_config::AuthConfig,
    pub oidc_config: wegent_backend_config::OidcConfig,
    pub oidc: Arc<crate::oidc_service::OidcService>,
    pub onboarding: Arc<wegent_onboarding::OnboardingResources>,
}
