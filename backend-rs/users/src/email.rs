// SPDX-License-Identifier: Apache-2.0

//! Address parsing shared by user and administrator profile updates.
pub(crate) fn normalize(raw: &str) -> Result<String, &'static str> {
    let email = raw.trim();
    let email = email
        .strip_suffix('>')
        .and_then(|s| s.rsplit_once('<'))
        .map_or(email, |(_, address)| address.trim());
    let (local, domain) = email
        .split_once('@')
        .ok_or("An email address must have an @-sign.")?;
    if local.is_empty() {
        return Err("There must be something before the @-sign.");
    }
    if domain.is_empty() {
        return Err("There must be something after the @-sign.");
    }
    if !domain.contains('.') {
        return Err("The part after the @-sign is not valid. It should have a period.");
    }
    if local.starts_with('.')
        || local.ends_with('.')
        || email.contains("..")
        || email.contains(char::is_whitespace)
        || local
            .chars()
            .any(|ch| ch.is_control() || "()<>[]:;,\\\"".contains(ch))
        || domain.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || label.chars().any(|c| !c.is_alphanumeric() && c != '-')
        })
        || !domain.chars().last().is_some_and(char::is_alphabetic)
        || email.len() > 254
    {
        return Err("The email address is not valid.");
    }
    let normalized = domain.to_lowercase();
    if ["test", "example", "invalid", "localhost", "local", "onion"]
        .iter()
        .any(|suffix| normalized == *suffix || normalized.ends_with(&format!(".{suffix}")))
    {
        return Err(
            "The part after the @-sign is a special-use or reserved name that cannot be used with email.",
        );
    }
    Ok(format!("{local}@{normalized}"))
}
