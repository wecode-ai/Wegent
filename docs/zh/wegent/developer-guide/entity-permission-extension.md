---
sidebar_position: 13
---

# 实体权限扩展

本文档介绍 Wegent 的统一资源分享权限架构，涵盖当前授权机制、权限处理逻辑、扩展架构设计，以及如何通过 `IExternalEntityResolver` 接入内部定制化授权系统。

## 概述

Wegent 的权限系统基于 `ResourceMember` 模型实现，支持两种成员绑定方式：

- **直接用户绑定** (`entity_type="user"`)：将具体用户添加为资源成员
- **实体绑定** (`entity_type="namespace"` 或自定义类型)：将外部实体（如群组、部门）绑定到资源，实体内的成员自动继承访问权限

实体绑定的核心扩展点是 `IExternalEntityResolver` 接口。开源版本内置了 `namespace` 类型的解析器，内部部署可通过注册自定义解析器接入企业组织架构（如部门、项目团队）。

## 当前授权机制

### 统一角色体系

系统使用 `BaseRole` 作为唯一的角色定义源：

| 角色 | 权限级别 | 说明 |
|------|---------|------|
| **Owner** | 最高 | 完全控制，可删除资源、转移所有权 |
| **Maintainer** | 高 | 管理成员和设置 |
| **Developer** | 中 | 修改内容 |
| **Reporter** | 低 | 只读访问 |
| **RestrictedAnalyst** | 最低 | 受限的只读访问 |

权限策略先处理明确的访问限制，再用 `get_highest_role()` 合并符合条件的角色，用 `has_permission()` 检查操作所需的权限级别。

### 成员状态

`ResourceMember.status` 有三种状态：

- `pending`：待审批
- `approved`：已批准（只有 approved 的成员才参与权限计算）
- `rejected`：已拒绝

### 资源成员模型

```
ResourceMember
├── resource_type: str      # 资源类型，如 "KnowledgeBase"
├── resource_id: int        # 资源 ID
├── entity_type: str        # "user" | "namespace" | 自定义类型
├── entity_id: str          # 实体标识符
├── role: str               # 角色值
├── status: str             # pending | approved | rejected
└── user_id: int | None     # 兼容字段，user 类型时自动同步
```

唯一约束：`(resource_type, resource_id, entity_type, entity_id)`

### 归属与授权的分离

权限系统中存在两个容易混淆的核心概念，必须明确区分：

| 维度 | 归属（Ownership） | 授权（Authorization） |
|------|-----------------|---------------------|
| **判定依据** | 资源的 `user_id` 字段（如 `Kind.user_id`） | `ResourceMember` 记录中的 `role` 字段 |
| **典型示例** | 知识库的创建者 | 被添加为成员并分配了 Owner 角色的用户 |
| **数据库体现** | 资源表的一行字段 | `resource_members` 表的一条记录 |
| **权限来源** | 创建者身份提供 Owner 角色，无需成员记录 | 必须通过成员绑定获得 |

**关键区别：**

1. **创建者（Creator）不等于 ResourceMember 中的 Owner**
   - 创建者由 `kb.user_id == user_id` 判定
   - `ResourceMember(role="Owner")` 是被授权的成员，不一定是创建者

2. **权限计算时两者是独立来源**
   - `resolve_knowledge_base_permission()` 为创建者加入 Owner 角色，并独立检查成员绑定
   - 创建者无需单独的成员记录。访问仍受明确的拒绝规则和具体操作的权限要求约束

3. **所有权转移只改变归属，不改变授权记录**
   - 转移后，新归属者的 `user_id` 被写入资源表
   - 旧的 `ResourceMember` 记录不会被自动删除
   - 如果旧创建者同时有 `ResourceMember(role="Owner")` 记录，转移后该记录仍然有效

4. **前端展示中的区分**
   - `PermissionSourceInfo.source_type="creator"` 表示归属来源
   - `PermissionSourceInfo.source_type="direct"` 表示直接授权来源
   - 创建者也会作为权限来源之一出现在 `get_my_permission_sources()` 的返回中

## 权限处理逻辑

### 知识库权限检查

`KnowledgeShareService.check_permission()` 调用 `get_user_knowledge_base_permission()` 加载知识库，再由 `knowledge_access_policy.py` 中的 `resolve_knowledge_base_permission()` 统一计算权限。

1. 检查创建者身份、直接成员记录和群组限制。直接成员的有效角色为 `RestrictedAnalyst`，或命中群组受限分析员规则时，其他授权不能覆盖拒绝结果。
2. 合并创建者、直接成员、组织、群组和实体来源。即使已有直接授权，仍会检查实体绑定。
3. `_append_entity_sources()` 将已批准的非用户绑定按实体类型分组。对已注册的类型，`app.ipc.group_roles.match_bindings()` 通过私有接口 `/uds/entities/matches` 向 Rust 查询匹配的 ID。只有匹配记录上的角色参与计算。
4. 取最高有效角色，与当前操作要求的角色比较。知识库列表和直接打开还要满足 `directAccessRequirement`，默认值为 `read`，设为 `edit` 时需具备文档管理权限。

### 列表查询中的实体权限

`KnowledgeService.get_all_knowledge_bases_grouped()` 通过 `build_direct_access_permission_context()` 批量收集权限。在 `knowledge_visibility_query.py` 中，`collect_entity_authorized_kbs()` 按可访问群组的 ID 查询 `namespace` 绑定。对于其他外部实体，先调用解析器的 `get_resource_ids_by_entity()` 获取候选知识库，再通过 `match_bindings()` 核实具体绑定。列表返回前会过滤不满足直接访问要求的知识库。

### 群组成员和继承

知识库通过 `knowledge/group_permissions.py` 的 `load_memberships()` 向 Rust 私有接口 `/uds/groups/memberships` 批量请求当前群组和上级群组的成员关系。`get_effective_roles_in_groups()` 优先合并本级角色，仅在本级没有匹配记录时继承最近一个有角色的上级群组。单个知识库检查受限分析员角色时保留所有来源，调用 `knowledge.group_permissions.get_effective_role_in_group()` 计算群组授权时排除以 `namespace` 为来源的成员关系。

Python 侧的 `iter_user_groups_with_roles()` 可批量读取直接成员和实体成员。指定 `deduplicate=False` 可保留每项角色的实体类型和 ID。

**群组实体成员 API：**

- `GET /api/groups/{group_name}/entity-members` — 列出群组的实体成员
- `POST /api/groups/{group_name}/entity-members` — 添加实体成员（仅 Owner）
- `PUT /api/groups/{group_name}/entity-members/{entity_type}/{entity_id}` — 更新实体成员角色（仅 Owner）
- `DELETE /api/groups/{group_name}/entity-members/{entity_type}/{entity_id}` — 移除实体成员（仅 Owner）

## 扩展架构设计

### 分享服务的职责

| 模块 | 职责 |
|------|------|
| `UnifiedShareService` | 管理成员，调用子类实现的 `check_permission()` 检查权限 |
| `KnowledgeShareService` | 通过知识库权限策略检查角色，并用 `get_my_permission_sources()` 返回权限来源 |
| `IExternalEntityResolver` | 在 Python 中提供候选资源、成员匹配和显示名称 |
| Rust `EntityResolver` | 为私有接口提供实体匹配和群组成员解析 |

### IExternalEntityResolver 接口

```python
class IExternalEntityResolver(ABC):
    @abstractmethod
    def match_entity_bindings(
        self, db, user_id, entity_type, entity_ids, user_context=None
    ) -> list[str]:
        """返回 entity_ids 中该用户实际匹配的 ID 列表"""

    @abstractmethod
    def get_resource_ids_by_entity(
        self, db, user_id, entity_type, resource_type="KnowledgeBase", user_context=None
    ) -> list[int]:
        """返回该用户通过此实体类型可访问的所有资源 ID"""

    @property
    def requires_display_name_snapshot(self) -> bool:
        """是否需要持久化显示名称快照（默认 True）"""
        return True

    def get_display_name(self, db, entity_id) -> Optional[str]:
        """解析单个实体的显示名称"""
        return None

    def batch_get_display_names(self, db, entity_ids) -> dict[str, str]:
        """批量解析显示名称（默认逐个调用 get_display_name）"""
```

### 解析器注册机制

解析器通过模块级注册表管理，在应用启动时注册：

```python
# app/services/share/__init__.py
register_entity_resolver("namespace", NamespaceEntityResolver)
# register_entity_resolver("department", DepartmentResolver)  # 自定义
```

注册后：
- `get_entity_resolver("namespace")` 返回单例实例
- `get_all_entity_types()` 返回所有已注册的类型列表
- 实例被缓存，重复获取返回同一对象

## 拓展机制

### 内置解析器：NamespaceEntityResolver

`NamespaceEntityResolver` 处理 `entity_type="namespace"` 的绑定。核心逻辑：

**match_entity_bindings()**：
- 输入：`entity_ids` = 绑定的 namespace ID 列表（字符串）
- 从已批准的直接用户和外部实体绑定出发，沿嵌套关系传播已验证的群组成员身份
- 返回用户实际属于的 namespace ID 子集

**get_resource_ids_by_entity()**：
- 先查用户属于哪些 namespace
- 再查这些 namespace 绑定了哪些 KnowledgeBase
- 返回去重后的 KB ID 列表

**requires_display_name_snapshot**：`False`
- namespace 名称可以从本地 `Namespace` 表实时查询，无需持久化快照

### 自定义解析器实现步骤

实现自定义解析器需要以下步骤：

**Step 1：创建解析器类**

```python
# app/services/share/department_resolver.py
from typing import Optional
from sqlalchemy.orm import Session
from app.services.external_entity_resolver import IExternalEntityResolver

class DepartmentResolver(IExternalEntityResolver):
    """企业部门权限解析器示例"""

    @property
    def requires_display_name_snapshot(self) -> bool:
        # 部门名称可从企业 API 实时查询，不持久化快照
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

        # 查询用户所属部门（示例：从企业系统或本地缓存表）
        user_dept_ids = self._get_user_department_ids(user_id)

        # 返回交集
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

        # 获取用户所属的所有部门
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
        # 从企业系统或缓存表查询部门名称
        return self._query_department_name(entity_id)

    def _get_user_department_ids(self, user_id: int) -> list[str]:
        # 内部实现：调用企业组织架构 API 或查询本地缓存
        pass

    def _query_department_name(self, entity_id: str) -> Optional[str]:
        pass
```

**Step 2：注册解析器**

```python
# app/services/share/__init__.py
from app.services.share.department_resolver import DepartmentResolver

register_entity_resolver("department", DepartmentResolver)
```

在 Rust 端实现 `backend-rs/access/src/permissions/mod.rs` 中的 `EntityResolver`，并通过 `EntityResolvers::register` 注册相同的 `department` 类型。两端须使用一致的实体 ID 和匹配规则。`read_memberships()` 发现两端注册的类型集合不一致时会报错。

**Step 3：添加资源成员**

通过 API 或 Service 层将部门绑定到知识库：

```python
from app.schemas.share import MemberRole
from app.services.share import knowledge_share_service

knowledge_share_service.add_member(
    db,
    resource_id=kb_id,
    current_user_id=owner_id,
    target_user_id=0,  # entity 类型时 target_user_id 为 0
    role=MemberRole.Reporter,
    entity_type="department",
    entity_id="dept_123",
    entity_display_name="技术部",  # 可选，若 requires_display_name_snapshot=True 则持久化
)
```

## 使用示例

### 完整场景：按部门共享知识库

**场景**：公司希望将 "产品规范" 知识库共享给 "产品部" 的所有成员。

**实现**：

1. 实现 `DepartmentResolver`（如上代码）
2. 在知识库权限管理中，Owner 添加部门成员：
   - entity_type = "department"
   - entity_id = "dept_product"
   - role = "Developer"
3. 查询列表时，`DepartmentResolver.get_resource_ids_by_entity()` 返回候选知识库，Rust 解析器核实用户属于 `dept_product`。
4. 该成员直接绑定的角色若为 `Reporter`，部门授予的 `Developer` 仍然生效。如果命中明确的访问限制，部门授权无法解除限制。

### 前端权限来源展示

`GET /api/share/KnowledgeBase/{resource_id}/my-permission-sources` 返回 `has_access`、`effective_role` 和 `sources`。是否能直接打开知识库以 `has_access` 为准。每条 `PermissionSourceInfo` 通过 `source_type` 标明来源。

- `creator`、`direct`、`share_link` 分别表示创建者、直接添加的成员和通过分享链接加入的成员。
- `organization`、`group_membership` 分别表示组织和群组角色。
- `entity_permission` 表示匹配的实体绑定。后端通过 `batch_get_display_names()` 获取实体名称。

## 最佳实践

1. **解析器应尽量轻量化**：`match_entity_bindings()` 在每次权限检查时都可能被调用，避免重量级查询。必要时引入本地缓存表或 Redis 缓存

2. **批量查询优于逐条查询**：如果底层系统支持批量 API，应重写 `batch_get_display_names()` 以避免 N+1 问题

3. **display_name 快照策略**：
   - 如果实体名称来自**可靠本地数据源**（如 Namespace 表），设置 `requires_display_name_snapshot = False`
   - 如果实体名称来自**外部系统**（如企业 API），设置 `requires_display_name_snapshot = True`，让系统在添加成员时持久化快照

4. **避免循环依赖**：解析器实现中不要导入 `KnowledgeShareService` 等上层 Service，保持 Resolver Layer 的独立性

5. **user_context 复用**：在列表查询等批量场景中，上层 Service 可将用户资料数据传入 `user_context`，避免解析器内部重复查询用户信息
