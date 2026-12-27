---
sidebar_position: 13
---

# Entity Permission Extension

This document describes Wegent's unified resource sharing permission architecture, covering the current authorization mechanism, permission processing logic, extension architecture design, and how to integrate internal customized authorization systems via `IExternalEntityResolver`.

## Overview

Wegent's permission system is implemented based on the `ResourceMember` model and supports two member binding modes:

- **Direct User Binding** (`entity_type="user"`): Add a specific user as a resource member
- **Entity Binding** (`entity_type="namespace"` or custom types): Bind an external entity (e.g., group, department) to a resource, and members within the entity automatically inherit access permissions

The core extension point for entity binding is the `IExternalEntityResolver` interface. The open-source version includes a built-in `namespace` type resolver, while internal deployments can register custom resolvers to integrate with enterprise organizational structures (e.g., departments, project teams).

## Current Authorization Mechanism

### Unified Role System

The system uses `BaseRole` as the single source of truth for role definitions:

| Role | Permission Level | Description |
|------|-----------------|-------------|
| **Owner** | Highest | Full control, can delete resources and transfer ownership |
| **Maintainer** | High | Manage members and settings |
| **Developer** | Medium | Modify content |
| **Reporter** | Low | Read-only access |
| **RestrictedAnalyst** | Lowest | Restricted read-only access |

The access policy applies explicit restrictions first. It then uses `get_highest_role()` to combine eligible roles and `has_permission()` to check the role required for an operation.

### Member Status

`ResourceMember.status` has three states:

- `pending`: Awaiting approval
- `approved`: Approved (only approved members participate in permission calculations)
- `rejected`: Rejected

### Resource Member Model

```
ResourceMember
├── resource_type: str      # Resource type, e.g., "KnowledgeBase"
├── resource_id: int        # Resource ID
├── entity_type: str        # "user" | "namespace" | custom type
├── entity_id: str          # Entity identifier
├── role: str               # Role value
├── status: str             # pending | approved | rejected
└── user_id: int | None     # Compatibility field, auto-synced for user type
```

Unique constraint: `(resource_type, resource_id, entity_type, entity_id)`

### Ownership vs Authorization

The permission system has two core concepts that are easily confused and must be clearly distinguished:

| Dimension | Ownership | Authorization |
|-----------|-----------|---------------|
| **Determination basis** | Resource's `user_id` field (e.g., `Kind.user_id`) | `role` field in `ResourceMember` records |
| **Typical example** | Creator of the knowledge base | A user added as a member and assigned the Owner role |
| **Database representation** | A field in the resource table row | A record in the `resource_members` table |
| **Permission source** | Creator status grants the Owner role without a membership record | Must be obtained through member binding |

**Key distinctions:**

1. **Creator is not equal to Owner in ResourceMember**
   - Creator is determined by `kb.user_id == user_id`
   - `ResourceMember(role="Owner")` is an authorized member, not necessarily the creator

2. **Ownership and membership are independent sources**
   - `resolve_knowledge_base_permission()` adds the Owner role for the creator and checks member bindings independently.
   - The creator needs no separate membership record. Explicit denials and action-specific access requirements still apply.

3. **Ownership transfer only changes ownership, not authorization records**
   - After transfer, the new owner's `user_id` is written to the resource table
   - Old `ResourceMember` records are not automatically deleted
   - If the old creator also has a `ResourceMember(role="Owner")` record, it remains valid after transfer

4. **Distinction in frontend display**
   - `PermissionSourceInfo.source_type="creator"` indicates ownership source
   - `PermissionSourceInfo.source_type="direct"` indicates direct authorization source
   - The creator also appears as one of the permission sources in the return value of `get_my_permission_sources()`

## Permission Processing Logic

### Knowledge Base Permission Checks

`KnowledgeShareService.check_permission()` calls `get_user_knowledge_base_permission()` to load the knowledge base. The `resolve_knowledge_base_permission()` function in `knowledge_access_policy.py` evaluates access.

1. Check creator status, direct membership and group restrictions. A direct member with the effective role `RestrictedAnalyst` or a user subject to the group restriction cannot override that denial through another grant.
2. Combine grants from the creator, direct membership, organization, group and entity bindings. Users with a direct grant are still eligible for entity grants.
3. `_append_entity_sources()` groups approved non-user bindings by entity type. For registered types, `app.ipc.group_roles.match_bindings()` calls the private Rust endpoint `/uds/entities/matches`. Only roles from matching IDs count.
4. Compare the highest eligible role with the role the operation requires. Listing or directly opening a knowledge base also requires satisfying `directAccessRequirement`. The default is `read`. The `edit` setting requires document management access.

### Entity Permissions in List Queries

`KnowledgeService.get_all_knowledge_bases_grouped()` collects permissions in batches through `build_direct_access_permission_context()`. In `knowledge_visibility_query.py`, `collect_entity_authorized_kbs()` looks up `namespace` bindings by accessible group ID. For other external entities it calls the resolver's `get_resource_ids_by_entity()` to find candidate knowledge bases, then verifies each binding with `match_bindings()`. The list excludes knowledge bases that fail the direct access requirement.

### Group Membership and Inheritance

The knowledge service uses `load_memberships()` in `knowledge/group_permissions.py` to fetch the group and ancestor memberships in a batch from the private Rust endpoint `/uds/groups/memberships`. The function `get_effective_roles_in_groups()` combines roles at the current level. Only when that level has no matching membership does it inherit from the nearest ancestor with a role. For a single knowledge base, restricted analyst checks consider all sources. The `knowledge.group_permissions.get_effective_role_in_group()` function excludes memberships whose source is `namespace` when computing group grants.

Python callers can use `iter_user_groups_with_roles()` to fetch direct and entity memberships in batches. Pass `deduplicate=False` to retain the entity type and ID for each role.

**Group entity member APIs:**

- `GET /api/groups/{group_name}/entity-members` — List group entity members
- `POST /api/groups/{group_name}/entity-members` — Add an entity member (Owner only)
- `PUT /api/groups/{group_name}/entity-members/{entity_type}/{entity_id}` — Update entity member role (Owner only)
- `DELETE /api/groups/{group_name}/entity-members/{entity_type}/{entity_id}` — Remove an entity member (Owner only)

## Extension Architecture Design

### Sharing Responsibilities

| Module | Responsibility |
|--------|----------------|
| `UnifiedShareService` | Manages members and calls the subclass implementation of `check_permission()`. |
| `KnowledgeShareService` | Checks roles through the knowledge base access policy and reports permission sources through `get_my_permission_sources()`. |
| `IExternalEntityResolver` | Provides candidate resource IDs, membership matching and display names in Python. |
| Rust `EntityResolver` | Resolves entity matches and group memberships for the private endpoints. |

### IExternalEntityResolver Interface

```python
class IExternalEntityResolver(ABC):
    @abstractmethod
    def match_entity_bindings(
        self, db, user_id, entity_type, entity_ids, user_context=None
    ) -> list[str]:
        """Return the list of entity IDs from entity_ids that the user actually matches"""

    @abstractmethod
    def get_resource_ids_by_entity(
        self, db, user_id, entity_type, resource_type="KnowledgeBase", user_context=None
    ) -> list[int]:
        """Return all resource IDs accessible by the user via this entity type"""

    @property
    def requires_display_name_snapshot(self) -> bool:
        """Whether to persist display name snapshots (default True)"""
        return True

    def get_display_name(self, db, entity_id) -> Optional[str]:
        """Resolve display name for a single entity"""
        return None

    def batch_get_display_names(self, db, entity_ids) -> dict[str, str]:
        """Batch resolve display names (defaults to individual get_display_name calls)"""
```

### Resolver Registration Mechanism

Resolvers are managed through a module-level registry and registered at application startup:

```python
# app/services/share/__init__.py
register_entity_resolver("namespace", NamespaceEntityResolver)
# register_entity_resolver("department", DepartmentResolver)  # Custom
```

After registration:
- `get_entity_resolver("namespace")` returns a singleton instance
- `get_all_entity_types()` returns the list of all registered types
- Instances are cached; repeated calls return the same object

## Extension Mechanism

### Built-in Resolver: NamespaceEntityResolver

`NamespaceEntityResolver` handles bindings with `entity_type="namespace"`. Core logic:

**match_entity_bindings()**:
- Input: `entity_ids` = List of bound namespace IDs (strings)
- Start with approved direct and external entity memberships and propagate verified membership through nested namespaces
- Return the subset of namespace IDs that the user actually belongs to

**get_resource_ids_by_entity()**:
- First query which namespaces the user belongs to
- Then query which KnowledgeBases are bound to those namespaces
- Return deduplicated KB ID list

**requires_display_name_snapshot**: `False`
- Namespace names can be queried in real-time from the local `Namespace` table, no need to persist snapshots

### Custom Resolver Implementation Steps

Implementing a custom resolver requires the following steps:

**Step 1: Create the resolver class**

```python
# app/services/share/department_resolver.py
from typing import Optional
from sqlalchemy.orm import Session
from app.services.external_entity_resolver import IExternalEntityResolver

class DepartmentResolver(IExternalEntityResolver):
    """Enterprise department permission resolver example"""

    @property
    def requires_display_name_snapshot(self) -> bool:
        # Department names can be queried from enterprise API in real-time
        return False

    def match_entity_bindings(
        self,
        db: Session,
        user_id: int,
        entity_type: str,
        entity_ids: list[str],
        user_context: Optional[dict] = None,
    ) -> list[str]:
        if entity_type != "department":
            return []

        # Query user's departments (example: from enterprise system or local cache table)
        user_dept_ids = self._get_user_department_ids(user_id)

        # Return intersection
        return list(set(entity_ids) & set(user_dept_ids))

    def get_resource_ids_by_entity(
        self,
        db: Session,
        user_id: int,
        entity_type: str,
        resource_type: str = "KnowledgeBase",
        user_context: Optional[dict] = None,
    ) -> list[int]:
        if entity_type != "department":
            return []

        # Get all departments the user belongs to
        user_dept_ids = self._get_user_department_ids(user_id)
        if not user_dept_ids:
            return []

        # Query resources bound to these departments.
        from app.models.resource_member import MemberStatus, ResourceMember

        results = (
            db.query(ResourceMember.resource_id)
            .filter(
                ResourceMember.resource_type == resource_type,
                ResourceMember.entity_type == "department",
                ResourceMember.entity_id.in_(user_dept_ids),
                ResourceMember.status == MemberStatus.APPROVED.value,
            )
            .all()
        )
        return list(set(r.resource_id for r in results))

    def get_display_name(self, db: Session, entity_id: str) -> Optional[str]:
        # Query department name from enterprise system or cache table
        return self._query_department_name(entity_id)

    def _get_user_department_ids(self, user_id: int) -> list[str]:
        # Internal implementation: call enterprise org API or query local cache
        pass

    def _query_department_name(self, entity_id: str) -> Optional[str]:
        pass
```

**Step 2: Register the resolver**

```python
# app/services/share/__init__.py
from app.services.share.department_resolver import DepartmentResolver

register_entity_resolver("department", DepartmentResolver)
```

Implement the Rust `EntityResolver` trait from `backend-rs/access/src/permissions/mod.rs` and register the same `department` type with `EntityResolvers::register`. Use consistent entity IDs and matching rules in both services. The `read_memberships()` call fails if the two services register different sets of entity types.

**Step 3: Add resource members**

Bind the department to a knowledge base via API or Service layer:

```python
from app.schemas.share import MemberRole
from app.services.share import knowledge_share_service

knowledge_share_service.add_member(
    db,
    resource_id=kb_id,
    current_user_id=owner_id,
    target_user_id=0,  # target_user_id is 0 for entity types
    role=MemberRole.Reporter,
    entity_type="department",
    entity_id="dept_123",
    entity_display_name="Technology Department",  # Optional, persisted if requires_display_name_snapshot=True
)
```

## Usage Examples

### Complete Scenario: Sharing Knowledge Base by Department

**Scenario**: The company wants to share the "Product Specifications" knowledge base with all members of the "Product Department".

**Implementation**:

1. Implement `DepartmentResolver` (as shown in the code above)
2. In the knowledge base permission management, the Owner adds a department member:
   - entity_type = "department"
   - entity_id = "dept_product"
   - role = "Developer"
3. On a list query, `DepartmentResolver.get_resource_ids_by_entity()` returns candidate knowledge bases. The Rust resolver verifies that the user belongs to `dept_product`.
4. A member with a direct `Reporter` grant still receives the department's `Developer` role. An explicit denial takes precedence over the department grant.

### Frontend Permission Source Display

`GET /api/share/KnowledgeBase/{resource_id}/my-permission-sources` returns `has_access`, `effective_role` and `sources`. Use `has_access` to determine whether the user can open the knowledge base directly. Each `PermissionSourceInfo` identifies the source in `source_type`.

- `creator`, `direct` and `share_link` represent the creator, a directly added member and a member who joined through a share link.
- `organization` and `group_membership` identify organization and group roles.
- `entity_permission` identifies a matching entity binding. The backend loads entity names through `batch_get_display_names()`.

## Best Practices

1. **Keep resolvers lightweight**: `match_entity_bindings()` may be called on every permission check. Avoid heavyweight queries. Introduce local cache tables or Redis caching when necessary.

2. **Batch queries over individual queries**: If the underlying system supports batch APIs, override `batch_get_display_names()` to avoid N+1 problems.

3. **Display name snapshot strategy**:
   - If entity names come from **reliable local data sources** (e.g., Namespace table), set `requires_display_name_snapshot = False`
   - If entity names come from **external systems** (e.g., enterprise APIs), set `requires_display_name_snapshot = True`, letting the system persist snapshots when adding members

4. **Avoid circular dependencies**: Resolver implementations should not import upper-layer Services like `KnowledgeShareService`. Keep the Resolver Layer independent.

5. **Reuse user_context**: In batch scenarios like list queries, the upper-layer Service can pass user profile data into `user_context`, preventing the resolver from redundantly querying user information internally.
