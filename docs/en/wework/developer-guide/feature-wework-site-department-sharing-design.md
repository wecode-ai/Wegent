---
sidebar_position: 26
---

# Department sharing for site access

The access dialog keeps its four scopes. In **Applications → Sites → Site row … → Access permissions**, select the fourth option. Type in the search field that appears below it and choose a member. When the directory is available, you can also select departments. Check the path and ID to distinguish departments with the same name. Remove a selection using its tag and save to revoke that grant. Select at least one target to save, or switch to Project members only. Department grants include all subdepartments and future members.

Site access policy v3 identifies departments by type and ID. Select up to 100 departments within policy and snapshot storage limits. Existing namespace grants remain readable. The default directory provides Wegent namespaces. The gateway checks active approved membership across the entire department subtree. Members who join later receive access automatically. Individually selected usernames retain their own grant. Individual and department grants apply independently. Removing one grant leaves any other applicable grant in effect. Department grants authorize site visits. The site owner and collaborators retain their management permissions.

Sites Platform commits the policy revision, active production snapshot update, idempotency receipt, and audit in one MySQL transaction. Preview and historical deployments keep their own snapshots and resolve the membership of referenced departments live. The ingress positive cache expires after 30 seconds. Saving revalidates every selected department, including retained entries. You must own each namespace or be an approved direct member, even if it appears in search results. External departments require a registered resolver to check membership on each visit. Visits that depend on a department grant fail if the directory is unavailable. The internal directory lookup accepts both the legacy namespace `department_ids` protocol and the typed `department_targets` protocol, so Platform and Wegent can roll out independently. New Platform uses the legacy shape for namespace-only selections and the typed shape when an external department is present.

## Local verification

Point the Wegent Backend's SITES_API_BASE_URL at local Sites Platform. Point the Platform's SITES_DIRECTORY_BACKEND_URL at the local Wegent Rust gateway. Set the same dedicated SITES_DIRECTORY_TOKEN on both services and use HTTPS for shared environments. Use an isolated test site to check multiple department selections, individual picks, mixed saves and reopening, the empty selection hint, resizing and keyboard navigation. Use the real gateway and MySQL to verify membership changes, multilevel inheritance and exclusion of departments that only share a name prefix, directory outages, legacy-client protection, and stale revisions. Check revocation for a cached visitor after the ingress cache expires.
