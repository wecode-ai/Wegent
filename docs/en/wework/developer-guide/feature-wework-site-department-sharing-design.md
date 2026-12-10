---
sidebar_position: 26
---

# Department sharing for site access

In **Applications → Sites → … → Access permissions**, deployments with the department directory label the fourth audience **Project members and selected people or departments**. The department tree shows selected and total counts for distinct active local members in each subtree. Checkboxes show whole-department, partial, and unselected states. Open a department to see its child departments and direct roster. Select direct members individually or across pages. Search by department name, username, or email to see grouped, highlighted department and member matches. Select all returned people, use View members to locate a department in the tree, or clear the search with Escape or ×. Remove targets from the selection list or clear the draft. Manual username entry remains available. The dialog body scrolls vertically while the title and footer stay visible.

Department grants store Wegent namespace IDs. The gateway checks active approved membership across the entire department subtree. Members who join later receive access automatically. Individually selected usernames retain their own grant. Members covered by a department grant inherit access from that department. To switch to individual grants, remove the department grants that cover those members and select people individually. Department grants authorize site visits. The site owner and collaborators retain their management permissions.

Sites Platform commits the policy revision, active production snapshot update, idempotency receipt, and audit in one MySQL transaction. Preview and historical deployments keep their own snapshots and resolve the membership of referenced departments live. The ingress positive cache expires after 30 seconds. New department grants require directory validation. Visits that depend on a department grant fail if the directory is unavailable.

## Local verification

Point the Wegent Backend's SITES_API_BASE_URL at local Sites Platform. Point the Platform's SITES_DIRECTORY_BACKEND_URL at the local Wegent Rust gateway. Set the same dedicated SITES_DIRECTORY_TOKEN on both services and use HTTPS for shared environments. Use an isolated test site to check multiple department selections, roster picks, mixed saves and reopening, manual entry, resizing and keyboard navigation. Use the real gateway and MySQL to verify membership changes, multilevel inheritance and exclusion of departments that only share a name prefix, directory outages, legacy-client protection, and stale revisions. Check revocation for a cached visitor after the ingress cache expires.
