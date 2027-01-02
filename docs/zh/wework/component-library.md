---
sidebar_position: 30
---

# Wework 组件库

Wework 使用 [UI SDK](https://github.com/vercel-labs/ui) 的 React 行为层，版本固定在 `@ui-sdk/core`、`@ui-sdk/react` 的 `0.1.0-beta.10`。UI SDK 负责控件语义、键盘、焦点与浮层；项目组件负责设计令牌、尺寸和业务适配。视觉规范以 `wework/DESIGN.md` 为准。

源码逐页结论、实际 Story 运行记录与未验边界见[组件迁移评审记录](./component-migration-review.md)。

## 入口与目录

| 入口                                      | 内容                                                 |
| ----------------------------------------- | ---------------------------------------------------- |
| `@wegent/collaboration/controls`          | 基础控件、设置布局、菜单、权限选择                   |
| `@wegent/collaboration/controls/entities` | 人员、协作者、小组成员、智能体、模型、看板字段选择   |
| `wework/src/components/library/index.ts`  | 桌面组件总入口，包含项目空间、设备、参与者等宿主适配 |
| `wework/src/stories/`                     | 使用生产组件的可运行示例                             |
| `wework/.storybook/`                      | 独立预览、语言、主题和 AI MCP 配置                   |

共享控件实现位于 `packages/collaboration/src/controls/`。业务组件保留在所属领域，通过统一入口导出；请求、权限、标识转换和持久化仍由业务调用方管理。

内置 DSH 扩展通过 `module` 贡献入口在桌面宿主的 React 树中渲染共享控件。旧的 `attach` 插槽有自己的 React 根，跨根传入共享组件会触发渲染或 Hook 错误。跨边界只传业务数据、订阅和操作，控件在宿主模块中导入。在打包 Electron 中打开实际入口验证挂载与交互。

## 运行示例

```bash
pnpm --filter wework storybook
pnpm --filter wework storybook:build
pnpm --filter wework components:audit
```

本地预览默认使用 `http://127.0.0.1:6006`，支持中文、英文和明暗主题。示例使用局部状态和样例数据，不启动桌面运行时，不连接个人账号。

当前示例包括按钮、文本输入、多行输入、复选框、开关、普通与可搜索选择、多选、滑块、分段选择、设置行、确认与输入弹窗，以及模型、权限、协作者和设备选择。示例分别展示禁用、只读、空结果、加载、失败、混合选择等适用状态。

## 自定义子智能体头像

### 制作可导入的头像主题包

在桌面端 **设置 → 个人 → 外观 → 子智能体头像 → 主题包** 点 **下载静态模板**。解压后修改 `manifest.json` 中的名称，换掉图片即可。最小主题包只需在同一目录放入以下清单、领队图 `leader.svg` 和成员图 `member.svg`。

```json
{ "version": 1, "name": "Citrus Cats" }
```

- 可选的 `leaderWorking.svg` 用于工作中的领队。成员可提供 `working.svg`、`done.svg`、`interrupted.svg` 和 `failed.svg`。缺少的状态沿用对应的基础图。
- 文件名或格式不同，可在清单中加入 `"images": { "leader": "leader.png", "member": "member.webp" }`。路径相对于清单。建议使用透明正方形静态图片，每边最多 2048 像素。SVG 最大 512 KiB，请使用独立图形，避免脚本、样式表、引用外部资源或动画。
- 名称最多 96 个 UTF-8 字节。清单最多 16 KiB。主题包最多 64 项，压缩前后各不超过 4 MiB。可直接导入文件夹，或把清单和图片一起压缩为 ZIP。清单位于压缩包根目录或第一层子目录。

### 制作动态头像

打开 **设置 → 个人 → 外观 → 子智能体头像 → 主题包**，点 **下载动态模板**。解压后可编辑 `manifest.json` 和 `spritesheet.webp`。保持每格尺寸相同、背景透明，每行从最左侧开始放连续姿势。也可以使用 PNG 并在清单中指定文件名。下面的例子使用两行四列，第一行待机，第二行工作。

```json
{
  "version": 2,
  "name": "My Cats",
  "spritesheet": "spritesheet.webp",
  "columns": 4,
  "rows": 2,
  "animations": {
    "idle": { "row": 0, "frames": 4, "fps": 3 },
    "working": { "row": 1, "frames": 4, "fps": 8 }
  }
}
```

- `row` 从 0 开始。`frames` 是有效帧数，每帧都要有可见内容。`fps` 是每秒帧数，取 1 到 30 的整数，默认 8。默认网格为 8 行 8 列，最多 11 行 8 列。图集宽度最多 2048 像素，高度最多 16,384 像素，总像素不超过 12,582,912。宽度需能被列数整除，高度需能被每组行数与组数的乘积整除。沿用静态包的大小和文件数量限制。
- `idle` 和 `working` 必填，循环播放。可单独设置领队的 `leader` 和 `leaderWorking`。未指定领队时复用成员图，只有 `leader` 时工作中的领队也使用它。
- 可选的 `starting` 在成员刚启动时播放一次，随后切到工作动作。完成 `done`、中断 `interrupted`、失败 `failed` 各播放一次并停在最后一帧，缺省时取待机图。为减少动态效果，系统可只显示静止姿势。
- 内置主题可以直接导出编辑。清单中的 `variants` 表示竖向排列的成员造型组数，默认 1，组数由图集尺寸和文件大小决定。每组有 `rows` 行，共用一份动作表。领队使用第一组。Work Pets 布局固定一组。
- 1 至 3 组沿用分派顺序。4 组起，客户端按分派批次打乱造型。不同批次的成员可能使用相同头像。导入时每帧最多保留 96 × 96 像素。每组转换成 8 行 8 列。若转换后的图集高度超过 16,384 像素或 PNG 超过 12 MiB，客户端会等比缩小后复检。如需 16 款高清成员，可用 768 × 12,288 像素的图集，设置 `"variants": 16`。旧主题可继续使用，升级清晰度需重新导入高清原图。
- `monochrome: true` 会用图片透明度作为蒙版，让机器人随界面文字颜色变化。制作彩色机器人时把它设为 `false`。启动动作由各主题的 `starting` 行决定，只有小黄鸭使用破壳动画。
- 若已有可使用的 Work Pets 精灵图，可把它重命名为 `spritesheet.webp`，与 `{"version":2,"name":"My Pet","layout":"work-pets"}` 清单一起导入。PNG 需设置 `spritesheet`。支持 1536 × 1872 和 1536 × 2288，两者都是每格 192 × 208。采用第 0、3、7、4、6、5 行作为待机、启动、工作、完成、中断、失败，可以用 `animations` 覆盖对应项。移动、检查和视线方向行默认不使用。
- 在 **主题包** 菜单点 **导入文件夹** 或 **导入主题包** 预览并确认，然后在头像列表中选择主题。修改后用同名包再次导入，点 **替换主题**。

### 开发内置头像组件

在 Storybook 的 `Business/SubagentAvatar` 中切换工作状态，预览机器人、默认小黄鸭、启动动作和替换图案。Web 与桌面共用 `@wegent/collaboration/conversation`，宿主需加载 `@wegent/collaboration/styles.css`。

- 为新内置头像选择一个稳定的 ID。Wework 用它保存用户的选择。不要使用 `cat` 或 `static`，这两个 ID 分别保留给动态猫咪模板和静态模板。
- 每个内置头像都必须用同一个 ID 在 [subagentAvatars](../../../packages/collaboration/src/conversation/avatars/SubagentAvatar.tsx) 中注册组件，在 [builtInThemes](../../../packages/collaboration/src/conversation/avatars/builtInThemes.ts) 中注册清单和精灵图。缺少后一项会导致设置页的导出功能无法通过类型检查。在中英文 `common.json` 中添加 `workbench.appearance_subagent_avatar_<id>`，为 **设置 → 个人 → 外观 → 子智能体头像** 中的选项命名。
- 单独使用时，在有尺寸的容器内放入 `<DuckAvatar state="working" assignmentIndex={1} />`。传入 `isLeader` 显示领巾，成员按从零开始的分派序号轮换配饰。
- 替换整套头像时，用下方的 `TeamTheme` 包住会话和侧栏的共同父节点。将图案组件定义在模块顶层，避免消息更新时重新挂载头像。组件还可以用 `seed` 区分成员，用 `assignmentIndex` 选择配饰。保留宿主提供的尺寸、点击行为和状态文案，自定义动画应尊重系统的减少动态效果设置。

```tsx
import type { ReactNode } from 'react'
import { Bird, Feather } from 'lucide-react'
import { SubagentAvatarContext, type SubagentAvatarArtProps } from '@wegent/collaboration/conversation'

function BirdAvatar({ isLeader, state }: SubagentAvatarArtProps) {
  const Icon = isLeader ? Bird : Feather
  return <Icon className="size-full" fill={state === 'working' ? 'currentColor' : 'none'} />
}

function TeamTheme({ children }: { children: ReactNode }) {
  return <SubagentAvatarContext.Provider value={BirdAvatar}>{children}</SubagentAvatarContext.Provider>
}
```

## AI 使用

Storybook 配置启用了 `@storybook/addon-mcp` 和组件清单功能。启动后，支持 HTTP MCP 的客户端可连接 `http://127.0.0.1:6006/mcp`，读取组件文档和示例。仓库不会自动修改个人 MCP 配置。

优先检索已有组件及其 Story，再编辑生产调用。`componentCatalog.test.tsx` 使用 UI SDK agent 验证基础组合能按可访问名称被发现和操作。每个控件必须有可访问名称；选项必须提供稳定值，业务标识不能使用显示名称代替。

## 选择控件

- 执行命令使用 `ActionMenu`；选择一个值使用 `SelectField`。
- 需要搜索、分组或多选时使用 `SearchableSelect`。异步搜索由业务层提供，保留请求失效和权限过滤。
- 单选的每次激活都会执行后续操作时使用 `activateSelected`。例如任务已经关联到某个项目时，再次选中同一项目可以改绑其中的事项。
- 开关使用 `Switch`；独立勾选使用 `Checkbox`；互斥选项使用 `RadioGroup` 和 `Radio`。
- 页面标签使用 `TabsRoot`、`TabsList`、`TabsTab`。桌面窗口顶部使用 `appearance="surface"`，由选中页签的底色标识当前工作区。
- 互斥设置和同一视图内的筛选统一使用[滑动式分段控件](../../../wework/DESIGN.md#68-sliding-segmented-controls) `SegmentedControl`，包括智能体的「能力来源」和紧凑设置。各选项单行等宽排列，切换时只有选中底块滑动，文字、图标和数量保持原位。开启「减少动态效果」时立即切换。页面导航使用标签页。参见 [Storybook 示例](../../../wework/src/stories/SegmentedControl.stories.tsx)。
- 设置页面复用 `SettingsGroup`、`SettingsRow`，不要再定义另一套行高、边框和标签布局。

```tsx
import { SearchableSelect } from "@wegent/collaboration/controls";
<SearchableSelect
  multiple
  value={selectedIds}
  onChange={setSelectedIds}
  options={people.map((person) => ({ value: person.id, label: person.name }))}
  accessibleLabel="参与者"
  searchPlaceholder="搜索参与者"
  emptyLabel="没有匹配的参与者"
  testId="issue-participants"
/>;
```

实际页面的文案通过 i18n 提供。相同用途的控件使用相同尺寸、圆角、选中态、禁用态和反馈规则；布局差异由容器表达。移动端触控目标至少 44px，桌面密度遵循设计规范。

表单使用共享 `Field`、`FieldLabel`、`FieldDescription`、`FieldError` 组合，显式显示字段名；输入与选择均使用 `default/outline` 并占满字段宽度（桌面 36px，移动 44px）。`MenuSelect field` 必须提供 `label`，自动复用同一组合；SettingsRow 和工具栏继续使用 `dense/plain`，并通过 `accessibleLabel` 提供稳定名称。

Composer 上下文行使用 `ComposerContextButton`，选值时使用 `SelectField` 或 `SearchableSelect` 的 `appearance="composer"`。协作项目有现成的 `ComposerProjectSelector`，调用时传入项目选项和可访问名称。Storybook 的 `Business/ComposerProjectSelector → Composer Context Row` 可对照三个入口的空闲、悬停和展开状态。由于这些控件共用尺寸、色彩和焦点规则，业务调用只处理数据、内容和布局宽度。

工具栏里的人员和插件选择也使用该样式。工作区选定后显示工作区名称。讨论工具栏在空间不足时换行，保留操作名称。事项详情的内联属性选择使用 `appearance="property"`，编辑表单的字段使用描边样式。

新建事项和新建项目共用 `ParticipantField` 与 `ParticipantToken`，已选成员和添加入口放在同一字段。

对话框页脚通过 `Button` 的 `primary`、`ghost`、`outline` 和 `destructive` 变体表达操作语义。行内删除入口复用 `DeleteIconButton` 或 `destructive-ghost`。同一组按钮使用统一的 `size`，禁用状态交由组件处理。

## 桌面工作台状态栏

完整桌面工作台的窗口底部只有一行状态栏。保留内容区圆角，状态栏与窗口外框同色。

- 单击左侧齿轮直接打开设置页。已配置云端地址且未登录时，“登录 Wegent”打开授权窗口，旁边的下拉箭头打开“账户与设置”菜单。登录后，点用户名或邮箱打开菜单。仅使用本地账号时，点人像图标。
- 有其他设备时，在“插件”后显示云朵和在线设备总数，包括在线的本机和忙碌设备。所有设备都离线时显示 0。只有本机时，“我的设备”放在“账户与设置”菜单中。有可用更新时，在左侧显示更新按钮。
- 云端连接和本机服务正常时不占位。需要处理的问题单独提醒，未登录不触发异常提醒。
- 中间留空。右端从左到右依次为模型额度、离开模式、铃铛和反馈。
- 工作台就绪后自动查询额度，按来源显示剩余额度。每组取各周期中最低的剩余百分比，同一来源的各组余量不同时显示范围。空间不足时只显示额度图标。登录云端后显示云端余额。暂无数据时保留额度图标和悬停提示。点击摘要或图标可查看[额度详情](./settings.md#account-menu-quota-details)、重置时间或手动刷新。

## 桌面工作台侧栏

主侧栏按 4px 网格排版。导航入口复用 `DesktopSidebarNavItem`，可折叠分组复用 `DesktopSidebarSectionHeader`。

- 单行条目使用 `sidebar-row`，整行高 32px。同级条目直接相接，连续两行中心相距 32px。排序容器不再添加行间距。
- 侧栏左右各留 4px，行内再留 8px。图标框从第 12px 开始，宽 16px，与文字相隔 8px。带图标的标题和项目内任务文字从第 36px 开始。无图标的置顶标题从第 12px 开始。
- 32px 列表行紧接主操作行。首行是 24px 分组标题时，上方留 4px。后续分组间留 24px。`sidebar-section-heading` 高 24px，下方留 8px。设备名称占一整行，不同设备组之间留 8px。
- 双行优先级任务至少高 48px。悬停、聚焦和展开时，检查同级标题起点和行中心是否保持对齐。

### 标题栏与右侧操作列

桌面主窗口的 48px 窗口栏为系统窗口按钮留出安全区。在标题或标签旁放置「+」（打开新标签页）。

- 左上角侧栏开关旁最多显示一条浅底待办提示，仅含来源图标和灰色摘要，不加箭头。悬停显示来源详情。展开侧栏时，若没有待办或已打开待处理，开关旁留空，方便拖动窗口。收起侧栏时隐藏提示，并将「工作台」移到开关旁。
- 四个视图共用窗口栏下方的标题行。左侧的「工作台」紧跟 WeWork，窄侧栏优先保留文字。下拉菜单仅滚动自定义工作台列表，分隔线下的「管理工作台」固定在底部。右侧依次放置放大镜和「…」（更多工具）。任务、助理和待办视图搜索会话，协作视图查找事项。菜单内容随视图切换。
- 任务、助理、协作、待办四个标签等宽，桌面高 40px，移动端高 44px。图标、文字与计数居中排列，间隔 4px。空间变小时先省略图标，再切换为图标和计数，保留可访问名称。选中标签用半粗体和居中的 32×2px 下划线。下划线滑动 300ms，目标视图淡入 150ms。开启减少动态效果时直接切换。
- 侧栏标签和助理列表共用 `SidebarCountBadge`，采用浅灰底、深灰字和等宽数字。深色主题改用半透明浅灰底和浅色字。选中标签的徽标反色。计数变化时保持标签列宽和字重不变。
- 常规窗口中，标签栏下方留 8px，主操作行高 32px，与列表首行的中心相距 32px。任务和协作视图分别显示「新建任务」和「新建事项」。两者与下方列表共用对齐线。图标中心距侧栏左缘 20px，图文间距为 8px，文字从 36px 处开始，字重为 600。助理视图的「交办工作」放在标题行的「更多工具」中。待办视图直接切换标签离开。
- 右侧操作组使用 `sidebar-actions`。普通图标按钮使用 `sidebar-icon-action`，菜单使用 `dense` 尺寸。常规窗口中，16px 图标居中放入 28px 方形按钮，按钮间留 4px，相邻图标中心相距 32px。窗口宽度不超过 767px 时，放大镜与「更多工具」各保留至少 44px × 44px 的点击区。
- 常规窗口中，最右图标的中心线距侧栏右边 20px。更多工具、分组新增和项目行末端操作都对齐这条线。标准图标框的右边距为 12px。
- 「新建任务」右侧的任务视图分体按钮沿用侧栏图标、悬停和选中样式。用三条横线的筛选图标表示优先级筛选。左侧图标执行当前操作，右侧箭头打开菜单，各自有独立的点击区和键盘焦点。
- 切换四个主视图时恢复各自上次选中的页面，顶栏标签数量不变。四个侧栏标签的右键菜单只显示「全部已读」，没有未读时禁用。
- 「个人助理」标题行的右侧，在「+」前放小号文字按钮「已安排」。点击后在当前页统一管理独立安排和可见的个人助理日程，保留原有任务绑定。沿用一层列表，切回对话时保留草稿。
- 个人助理对话的右侧标题栏常驻「日程」，用于管理这位助理的安排。输入框旁的「设日程」只带入草稿文字，附件留在原对话。确认前不保存或执行。团队对话不显示这两个入口。
- 待办筛选栏左侧用随内容定宽的 `SegmentedControl` 切换「待处理 / 已处理」。列表总数用普通数字，与上方未读徽标区分。仅在「待处理」有条目时显示「全部忽略」。
- 「全部忽略」和通知中心的「全部已读」共用 `outline` 按钮，右侧用 1×16px 竖线与刷新隔开，线两侧各留 6px。空间不足时优先保留文字，最窄时用带提示和可访问名称的图标按钮。没有批量操作时一并移除竖线，刷新保持靠右。

### 会话标题栏

侧栏品牌名使用 `text-heading-sm`（默认 18px），字重 600。桌面会话标题使用 `text-base`（默认 14px），字重 500。文件夹和两侧工具栏的常态图标使用 `text-text-secondary`，标题保留主文字色。悬停、选中、菜单打开和键盘聚焦时保留各自的反馈。

- 标准图标框为 16px，居中放在 28px 方形点击区内。两端图标框距面板边缘 12px。相邻按钮点击区间隔 4px，图标框间隔 16px，中心距 32px。这个规则同样适用于展开侧栏和文件夹按钮。
- 会话标题与侧栏共用 `workbench-icon-label`。从文件夹图标框右边到文字起点留 8px，包含按钮内边距。标题截断时，项目详情和重命名的点击区仍须独立。
- 下表从会话面板左边缘量起。收起侧栏后，展开图标从 12px 开始。右侧面板增减按钮时，最右图标的位置保持不变。

| 侧栏状态 | 文件夹左边 | 带文件夹的标题起点 | 无文件夹的标题起点 |
| --- | --- | --- | --- |
| 展开 | 12px | 36px | 12px |
| 收起 | 44px | 68px | 44px |

参见[侧栏设计规范](../../../wework/DESIGN.md#53-sidebar)。

## 面板整行操作

面板里只有一个主操作的行（如「变更」）使用 [`PanelActionRow`](../../../packages/collaboration/src/controls/PanelActionRow.tsx)，从 `@wegent/collaboration/controls` 导入。行内有图标、长标题和数字时，标题用 `min-w-0 flex-1 truncate`，两端内容保持固定。

- 面板左右各预留至少 12px。高亮背景和点击区域相比分隔线左右各扩展 8px，图标和数字仍与分隔线两端对齐。悬停、键盘聚焦和展开时均保持对齐。
- 分支选择器等已有交互语义的控件，只在触发器上复用 `panelActionRowLayout`，保留原有焦点和键盘行为。侧栏、普通菜单和设置行沿用各自的规范。
- 在 Storybook 打开 `Controls/PanelActionRow → Long Label → Interactions`，检查展开前后的两侧间距、数字对齐、点击展开和 Enter 收起。
- 详见[设计规范](../../../wework/DESIGN.md#panel-action-rows)和 [Storybook 示例](../../../wework/src/stories/PanelActionRow.stories.tsx)。

## 弹窗和浮层

`DialogSurface` 组合 SDK Dialog 或 AlertDialog，业务方控制关闭和提交中的取消限制。自定义页面遮罩可使用默认的原位布局；需要浏览器顶层的内容使用 `inline={false}`。嵌入步骤使用 `InlinePanel` 管理 Escape 层级和焦点恢复，父弹层持有模态隔离。

浮动抽屉通过 `DialogSurface` 的 `onOutsidePress` 处理遮罩点击，并沿用未保存确认和提交中的关闭限制。嵌入抽屉的页面由外层管理模态交互。

一个弹层只保留一个焦点和关闭所有者。使用 SDK 浮层之后，删除旧的 Escape、Tab 循环、背景隔离、窗口滚动及定位监听。专业编辑器的文本编辑行为继续由其编辑器管理；编辑器外的按钮和选择控件使用项目组件库。

## 覆盖与验证

迁移仍在进行，不能将当前示例列表视为全部界面已经迁移的证明。`components:audit` 报告生产源码中手写的 JSX 控件与交互角色，以及内置 DSH 客户端通过 React `createElement` 创建的原生控件。JSX 中提供给 SDK render 的原生节点和隐藏浏览器文件输入不计入遗漏。清单必须结合生产调用、类型检查、行为测试和真实预览一起审查。

变更公开组件时同步更新示例、说明和生产调用。保留已有 `data-testid`。临时截图、日志和构建产物不提交。完整回归由既有推送和 CI 流程承担；本地按仓库规则执行定向验证。

## 业务组件示例

| Storybook 分组                   | 检查行为                                       |
| -------------------------------- | ---------------------------------------------- |
| Business/IssueOwnerPicker        | 未分配、人员选择和禁用分配                     |
| Business/MemberSearchPicker      | 搜索、多选、加载、目录失败和保存中             |
| Business/ProjectAgentPicker      | 智能体选择、空目录、加载、失败和保存中禁用操作 |
| Business/GroupParticipantsEditor | 负责人、成员、职责和只读名单                   |
| Business/ProjectSpacePickerMenu  | 本地与云端分组、搜索、排序和移除项目选择       |
| Business/ProjectBoardGroupPicker | 看板字段搜索和空字段列表                       |
| Business/BoardViewTagPicker      | 已有标签、占用标签、新建标签和长度校验         |

以上示例使用生产组件、本地状态和确定性示例数据。通过工具栏比较中英文与明暗主题。静态构建仅证明模块可解析，不能替代浏览器渲染和生产服务验证。

已对运行中的开发服务验证 MCP 握手、工具发现、`docs-list`、ProjectAgentPicker 的 `docs-show` 和 `stories-preview`。返回预览地址不代表已经通过浏览器交互验证。

公开目录还包括 Business/IssueParticipantPicker（搜索、空结果、目录失败和禁用）和 Business/GitAccountConfiguration（正常、文本入口、打开失败和设备权限限制）。Git 配置示例仅在本地记录目标地址，不打开外部设置或访问凭证。

Business/BranchPicker 包含加载、空分支、目录失败后重试和分支操作禁用示例。Controls/SelectField 的 KeyboardSequence 在选择器前后放置输入框，用于检查焦点导航。

## 完整示例索引与公开 API 覆盖

下表链接到可运行 Story 的源码，所有示例直接使用生产控件或生产组合适配。工具栏提供中英文与明暗主题。新增控件需要同步加入此索引。

| 示例源码                                                                                       | 覆盖范围                                                                 |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [ActionButtons](../../../wework/src/stories/ActionButtons.stories.tsx)                         | 生产组件与适用状态                                                       |
| [BoardViewTagPicker](../../../wework/src/stories/BoardViewTagPicker.stories.tsx)               | 生产组件与适用状态                                                       |
| [BranchPicker](../../../wework/src/stories/BranchPicker.stories.tsx)                           | 生产组件与适用状态                                                       |
| [Button](../../../wework/src/stories/Button.stories.tsx)                                       | 生产组件与适用状态                                                       |
| [Checkbox](../../../wework/src/stories/Checkbox.stories.tsx)                                   | 生产组件与适用状态                                                       |
| [Collapsible](../../../wework/src/stories/Collapsible.stories.tsx)                             | 关闭、初始展开；保留面板输入值                                           |
| [ComposerComparison](../../../wework/src/stories/ComposerComparison.stories.tsx)               | 三条生产输入链，以及任务级输出速度与缓存摘要、零命中、结算后和仅有缓存用量的状态；在 Persistent Commands 中切换持续模式开关，比较 `/goal`、`/persistent` 与「＋ → 目标」。真实输入框使用本地模拟发送，可验证连续追发 |
| [ComposerProjectSelector](../../../wework/src/stories/ComposerProjectSelector.stories.tsx)     | 生产组件与适用状态                                                       |
| [DeviceSelect](../../../wework/src/stories/DeviceSelect.stories.tsx)                           | 生产组件与适用状态                                                       |
| [Dialogs](../../../wework/src/stories/Dialogs.stories.tsx)                                     | 生产组件与适用状态                                                       |
| [Feedback](../../../wework/src/stories/Feedback.stories.tsx)                                   | 生产组件与适用状态                                                       |
| [GitAccountConfiguration](../../../wework/src/stories/GitAccountConfiguration.stories.tsx)     | 生产组件与适用状态                                                       |
| [GroupParticipantsEditor](../../../wework/src/stories/GroupParticipantsEditor.stories.tsx)     | 生产组件与适用状态                                                       |
| [IconButton](../../../wework/src/stories/IconButton.stories.tsx)                               | 生产组件与适用状态                                                       |
| [IssueOwnerPicker](../../../wework/src/stories/IssueOwnerPicker.stories.tsx)                   | 生产组件与适用状态                                                       |
| [IssueParticipantPicker](../../../wework/src/stories/IssueParticipantPicker.stories.tsx)       | 生产组件与适用状态                                                       |
| [LayoutRegression](../../../wework/src/stories/LayoutRegression.stories.tsx)                   | 生产组件与适用状态                                                       |
| [MemberSearchPicker](../../../wework/src/stories/MemberSearchPicker.stories.tsx)               | 生产组件与适用状态                                                       |
| [MenuPrimitives](../../../wework/src/stories/MenuPrimitives.stories.tsx)                       | 生产组件与适用状态                                                       |
| [Menus](../../../wework/src/stories/Menus.stories.tsx)                                         | 生产组件与适用状态                                                       |
| [ModelSelector](../../../wework/src/stories/ModelSelector.stories.tsx)                         | 表单中的单模型选择也使用此控件。通过 `field.defaultOption` 提供跟随选项，选择时回传 `null`。仅有 ID 和名称的目录使用 `ModelReferenceField`。见 Settings Field 示例。 模型选择、推理滑杆及支持模型的 ∞ 持续模式。在 Persistent Mode 示例中先打开演示开关，再从 Ultra 直接右拖观察 ∞ 填充。填满后松手，向左拖动 ∞ 试选普通档位。选中持续模式后可演示运行计时和休眠倒计时 |
| [OverlayParts](../../../wework/src/stories/OverlayParts.stories.tsx)                           | 浮层箭头、快捷键、上下文菜单、数据菜单                                   |
| [PanelActionRow](../../../wework/src/stories/PanelActionRow.stories.tsx)                       | 面板整行操作、长标题与禁用状态                                           |
| [PermissionModeSelector](../../../wework/src/stories/PermissionModeSelector.stories.tsx)       | 生产组件与适用状态                                                       |
| [Popover](../../../wework/src/stories/Popover.stories.tsx)                                     | 生产组件与适用状态                                                       |
| [Progress](../../../wework/src/stories/Progress.stories.tsx)                                   | 生产组件与适用状态                                                       |
| [ProjectAgentPicker](../../../wework/src/stories/ProjectAgentPicker.stories.tsx)               | 生产组件与适用状态                                                       |
| [ProjectBoardGroupPicker](../../../wework/src/stories/ProjectBoardGroupPicker.stories.tsx)     | 生产组件与适用状态                                                       |
| [ProjectCollaboratorPicker](../../../wework/src/stories/ProjectCollaboratorPicker.stories.tsx) | 生产组件与适用状态                                                       |
| [ProjectSpacePickerMenu](../../../wework/src/stories/ProjectSpacePickerMenu.stories.tsx)       | 生产组件与适用状态                                                       |
| [RadioGroup](../../../wework/src/stories/RadioGroup.stories.tsx)                               | 生产组件与适用状态                                                       |
| [RangeSlider](../../../wework/src/stories/RangeSlider.stories.tsx)                             | 生产组件与适用状态                                                       |
| [Resizable](../../../wework/src/stories/Resizable.stories.tsx)                                 | 横向、纵向、禁用、受控布局与提交保存（仅局部状态）                       |
| [ScrollArea](../../../wework/src/stories/ScrollArea.stories.tsx)                               | 生产组件与适用状态                                                       |
| [SearchableSelect](../../../wework/src/stories/SearchableSelect.stories.tsx)                   | 生产组件与适用状态                                                       |
| [SegmentedControl](../../../wework/src/stories/SegmentedControl.stories.tsx)                   | 生产组件与适用状态                                                       |
| [SelectField](../../../wework/src/stories/SelectField.stories.tsx)                             | 生产组件与适用状态                                                       |
| [Settings](../../../wework/src/stories/Settings.stories.tsx)                                   | 设置分组、响应式导航、真实模型连接表单（宽屏/窄屏）                      |
| [Switch](../../../wework/src/stories/Switch.stories.tsx)                                       | 生产组件与适用状态                                                       |
| [Tabs](../../../wework/src/stories/Tabs.stories.tsx)                                           | 生产组件与适用状态                                                       |
| [Field](../../../wework/src/stories/Field.stories.tsx)                                         | 表单标签、说明和错误关联；default/outline 字段                           |
| [TextField](../../../wework/src/stories/TextField.stories.tsx)                                 | 生产组件与适用状态                                                       |
| [Textarea](../../../wework/src/stories/Textarea.stories.tsx)                                   | 生产组件与适用状态                                                       |
| [Toast](../../../wework/src/stories/Toast.stories.tsx)                                         | 成功、错误、加载；真实 TransientNotice 锚定长文本、2200ms 关闭与持久操作 |
| [VirtualTree](../../../wework/src/stories/VirtualTree.stories.tsx)                             | 空、禁用、1000 行虚拟化、远端节点显示                                    |
| [InlinePanel](../../../wework/src/stories/InlinePanel.stories.tsx)                             | 真实 TemplatePanel 嵌入父 Dialog；普通与提交中步骤，Escape 与焦点恢复    |
| [AutomationTaskSelection](../../../wework/src/stories/AutomationTaskSelection.stories.tsx)     | 真实自动化工作区的任务搜索、离线项、空态                                 |
| [ConversationQueue](../../../wework/src/stories/ConversationQueue.stories.tsx)                 | 真实生产组件与适用状态                                                   |
| [SubagentAvatar](../../../wework/src/stories/SubagentAvatar.stories.tsx) | 机器人、小黄鸭、启动动作、整套替换、五种状态 |
| [PlanningDragAndDrop](../../../wework/src/stories/PlanningDragAndDrop.stories.tsx)             | 真实生产组件与适用状态                                                   |
| [RuntimeSettingsPage](../../../wework/src/stories/RuntimeSettingsPage.stories.tsx)             | 真实生产组件与适用状态                                                   |
| [Sortable](../../../wework/src/stories/Sortable.stories.tsx)                                   | 真实生产组件与适用状态                                                   |
| [TaskDescriptionEditor](../../../wework/src/stories/TaskDescriptionEditor.stories.tsx)         | 真实生产组件与适用状态                                                   |
| [ViewportReview](../../../wework/src/stories/ViewportReview.stories.tsx)                       | 真实生产组件与适用状态                                                   |

公开入口对照如下。类型导出不单独计数；低层部件通过有效组合演示，不要求脱离其根组件独立运行。此表是源码覆盖清单，不能当作逐页面 UI 验收结果。

| 类别             | 数量 | 未覆盖项                                    |
| ---------------- | ---- | ------------------------------------------- |
| 直接生产组件示例 | 100  | 0                                           |
| 生产组合间接覆盖 | 5    | 0                                           |
| 非独立视觉 API   | 7    | Context、控制器与 toaster；随对应根组件使用 |

`Resizable` 的拖动与键盘调整交给 SDK；只在 `onLayoutCommit` 保存，`onLayoutChange` 更新受控布局。`CollapsibleRoot/Trigger/Panel` 替代各处独立展开逻辑。`ToastRegion` 持有局部 toaster 队列，`TransientNotice` 负责业务消息和锚定；有操作的消息持续显示，普通消息自动关闭，示例的回调保持稳定。

本轮索引、格式和类型检查不能替代新增示例的浏览器交互验证；静态构建与 MCP 的既有成功记录不自动适用于后续新增控件。

`InlinePanel` 用于既有父弹窗内的步骤，只管理 Escape 层级和卸载后的焦点恢复，不新增 modal role。嵌入模板步骤复用真实 `TemplatePanel`，父弹窗继续拥有背景隔离与整体取消。

初始目录的 52 个 Story 文件涵盖 112 个公开值导出，其中有 100 个直接示例、5 个生产组合示例、7 个非视觉 API。`SortableDragArea` 示例保留独立键盘手柄，并从指针激活区域排除文本输入。此清单来自公开入口和 Story 源码；源码审查、运行 Story 检查和原生真实页面验收是独立证据，不可互相替代。
