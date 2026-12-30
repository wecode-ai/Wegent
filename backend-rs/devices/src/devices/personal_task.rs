use super::{DeviceItem, DeviceType};
impl DeviceItem {
    /// Personal work routes App RPCs to a specific, consenting installation.
    pub fn into_personal_task_device(mut self) -> Option<Self> {
        if self.device_type == DeviceType::App {
            let access = self
                .runtime_features
                .as_ref()?
                .remote_task_access
                .as_ref()?;
            if access.version != 1 || !access.enabled {
                return None;
            }
            self.device_id = self
                .execution_target_id
                .as_ref()
                .filter(|s| !s.is_empty())?
                .clone();
        }
        Some(self)
    }
}
