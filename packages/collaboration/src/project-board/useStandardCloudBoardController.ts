// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState } from "react";
import { hasTooManyTags } from "../tagging";
import type { CollaborationTranslate } from '../i18n'
import type { IssueParticipationSource } from '../issueParticipation'
import {
  buildStandardCloudBoardBreadcrumb,
  indexBoardHierarchy,
  indexBoardParents,
  isBoardRoot,
} from './parentBoardGrouping'
import { boardViewMembership, matchesBoardView, savedBoardColumns, type SavedBoardView } from './projectBoardViews'

import {
  boardPriorities,
  compareProjectBoardItems,
} from "./projectBoardSorting";
import type {
  ProjectBoardColumn,
  ProjectBoardStatePort,
} from "./ProjectBoardBody";
import {
  useProjectBoardState,
  type ProjectBoardGroupBy,
  type ProjectBoardStateOptions,
} from "./useProjectBoardState";

export interface ProjectBoardPosition {
  beforeItemId: string | null;
}

export interface StandardCloudBoardItem extends IssueParticipationSource {
  id: string;
  parent_id: string | null;
  can_view_detail?: boolean
  cloud_project_id?: string | number;
  assignee_agent_id?: string | null;
  assignee_agent_name?: string | null;
  assignee_team_id?: number | null;
  assignee_team_name?: string | null;
  priority: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
  status: string;
  tags: string[];
  version?: number;
}

export interface StandardCloudBoardStatus {
  color?: string;
  id: string;
  name: string;
}

/** Apply a committed position without replacing other cards' concurrent fields. */
export function mergePersistedBoardMove<T extends StandardCloudBoardItem>(
  items: T[],
  saved: T,
  position: ProjectBoardPosition,
): T[] {
  const current = items.find((item) => item.id === saved.id);
  if (!current || (current.version ?? -1) >= (saved.version ?? 0)) return items;
  const siblings = items
    .filter(
      (item) =>
        item.id !== saved.id &&
        item.parent_id === saved.parent_id &&
        item.cloud_project_id === saved.cloud_project_id,
    )
    .map((item) => {
      // Shift global rank slots without collapsing gaps owned by invisible siblings.
      const removedRank =
        item.sort_order - (item.sort_order > current.sort_order ? 1 : 0);
      return {
        ...item,
        sort_order: removedRank + (removedRank >= saved.sort_order ? 1 : 0),
      };
    });
  siblings.push(saved);
  siblings.sort((a, b) => compareProjectBoardItems(a, b, []));
  const ranks = siblings.map((item) => item.sort_order);
  // The visible anchor also preserves intent when another move changed cached ranks.
  if (
    position.beforeItemId === null ||
    siblings.some((item) => item.id === position.beforeItemId)
  ) {
    siblings.splice(
      siblings.findIndex((item) => item.id === saved.id),
      1,
    );
    const index =
      position.beforeItemId === null
        ? siblings.length
        : siblings.findIndex((item) => item.id === position.beforeItemId);
    siblings.splice(index, 0, saved);
  }
  const positions = new Map(
    siblings.map((item, index) => [item.id, ranks[index]]),
  );
  return items.map((item) => {
    const position = positions.get(item.id);
    if (item.id === saved.id) return { ...saved, sort_order: position! };
    return position === undefined || position === item.sort_order
      ? item
      : { ...item, sort_order: position };
  });
}

export interface StandardCloudBoardAssignee {
  id: string;
  name: string;
  type: "user" | "agent" | "team";
}

export interface StandardCloudBoardColumnLabels {
  noPriority: string;
  noTag: string;
  priority: Record<string, string>;
  unassigned: string;
}

export interface StandardCloudBoardColumnOptions<
  T extends StandardCloudBoardItem,
> {
  assignees?: StandardCloudBoardAssignee[];
  getDotClass?: (
    groupBy: ProjectBoardGroupBy,
    value: string,
    status?: StandardCloudBoardStatus,
  ) => string;
  groupBy: ProjectBoardGroupBy;
  items: T[];
  labels: StandardCloudBoardColumnLabels;
  statuses: StandardCloudBoardStatus[];
  tags?: string[];
}

function itemAssignee(
  item: StandardCloudBoardItem,
): StandardCloudBoardAssignee | null {
  if (item.assignee_user_id != null) {
    return {
      id: String(item.assignee_user_id),
      name: item.assignee_name || String(item.assignee_user_id),
      type: "user",
    };
  }
  if (item.assignee_agent_id) {
    return {
      id: item.assignee_agent_id,
      name: item.assignee_agent_name || item.assignee_agent_id,
      type: "agent",
    };
  }
  if (item.assignee_team_id) {
    return {
      id: String(item.assignee_team_id),
      name: item.assignee_team_name || String(item.assignee_team_id),
      type: "team",
    };
  }
  return null;
}

export function standardCloudBoardAssigneeValue(
  assignee: Pick<StandardCloudBoardAssignee, "id" | "type">,
): string {
  return assignee.type === "user"
    ? assignee.id
    : `${assignee.type}:${assignee.id}`;
}

export function createStandardCloudBoardColumns<
  T extends StandardCloudBoardItem,
>({
  assignees = [],
  getDotClass = () => "bg-zinc-400",
  groupBy,
  items,
  labels,
  statuses,
  tags = [],
}: StandardCloudBoardColumnOptions<T>): ProjectBoardColumn[] {
  if (groupBy === "status") {
    return statuses.map((status) => ({
      type: "status" as const,
      dotClass: getDotClass(groupBy, status.id, status),
      groupValue: status.id,
      key: status.id,
      label: status.name,
      status: status.id,
    }));
  }
  if (groupBy === "priority") {
    return boardPriorities.map((priority) => ({
      dotClass: getDotClass(groupBy, priority),
      groupValue: priority,
      key: `priority-${priority}`,
      label:
        priority === "none"
          ? labels.noPriority
          : (labels.priority[priority] ?? priority),
      status: "",
    }));
  }
  if (groupBy === "assignee") {
    const available = new Map<string, StandardCloudBoardAssignee>();
    for (const assignee of assignees) {
      available.set(standardCloudBoardAssigneeValue(assignee), assignee);
    }
    for (const item of items) {
      const assignee = itemAssignee(item);
      if (assignee) {
        available.set(standardCloudBoardAssigneeValue(assignee), assignee);
      }
    }
    return [
      ...[...available.entries()].map(([groupValue, assignee]) => ({
        dotClass: getDotClass(groupBy, groupValue),
        groupValue,
        key: `assignee-${groupValue.replace(":", "-")}`,
        label: assignee.name,
        status: "",
      })),
      {
        dotClass: getDotClass(groupBy, ""),
        groupValue: "",
        key: "assignee-unassigned",
        label: labels.unassigned,
        status: "",
      },
    ];
  }
  const availableTags = new Set(tags);
  for (const item of items) {
    for (const tag of item.tags) availableTags.add(tag);
  }
  return [
    ...[...availableTags]
      .sort((left, right) => left.localeCompare(right))
      .map((tag) => ({
        type: "tag" as const,
        dotClass: getDotClass(groupBy, tag),
        groupValue: tag,
        // The empty lane owns tag-untagged. Use a distinct namespace for its literal namesake.
        key: tag === 'untagged' ? `tag:${tag}` : `tag-${tag}`,
        label: tag,
        status: "",
      })),
    {
      dotClass: getDotClass(groupBy, ""),
      groupValue: "",
      key: "tag-untagged",
      type: "tag" as const,
      label: labels.noTag,
      status: "",
    },
  ];
}

export interface StandardCloudBoardHostExtensions<
  T extends StandardCloudBoardItem,
> {
  getSearchText(item: T): string;
  noTagGroupValue?: string;
}

export interface StandardCloudBoardFilterInput<
  T extends StandardCloudBoardItem,
> {
  column: ProjectBoardColumn;
  extensions: StandardCloudBoardHostExtensions<T>;
  items: T[];
  state: Pick<
    ProjectBoardStatePort,
    "groupBy" | "groupFilter" | "query" | "getColumnSort"
  >;
}

export function matchesStandardCloudBoardColumn<
  T extends StandardCloudBoardItem,
>(
  item: T,
  column: ProjectBoardColumn,
  groupBy: ProjectBoardGroupBy,
  extensions: Pick<StandardCloudBoardHostExtensions<T>, "noTagGroupValue">,
): boolean {
  const type = column.type ?? groupBy;
  if (type === "unmatched")
    return !(column.unmatchedColumns ?? []).some((candidate) =>
      matchesStandardCloudBoardColumn(item, candidate, groupBy, extensions),
    );
  if (type === "status") return item.status === column.groupValue;
  if (type === "priority") return item.priority === column.groupValue;
  if (type === "assignee") {
    const assignee = itemAssignee(item);
    return assignee
      ? standardCloudBoardAssigneeValue(assignee) === column.groupValue
      : column.groupValue === "";
  }
  const noTagGroupValue = extensions.noTagGroupValue ?? "";
  return column.groupValue === noTagGroupValue
    ? item.tags.length === 0
    : item.tags.includes(column.groupValue);
}

function matchesBoardSearch<T extends StandardCloudBoardItem>(
  item: T,
  query: string,
  extensions: StandardCloudBoardHostExtensions<T>
) {
  return !query || extensions.getSearchText(item).toLocaleLowerCase().includes(query)
}

export function filterStandardCloudBoardItems<
  T extends StandardCloudBoardItem,
>({
  column,
  extensions,
  items,
  state,
}: StandardCloudBoardFilterInput<T>): T[] {
  if (state.groupFilter && column.key !== state.groupFilter) return []
  const query = state.query.trim().toLocaleLowerCase();
  const sortBy = state.getColumnSort(column.key);
  return items
    .filter(
      (item) =>
        matchesStandardCloudBoardColumn(
          item,
          column,
          state.groupBy,
          extensions,
        ) &&
        matchesBoardSearch(item, query, extensions),
    )
    .sort((left, right) => compareProjectBoardItems(left, right, sortBy));
}

export interface StandardCloudBoardDrop {
  beforeItemId: string | null;
  column: ProjectBoardColumn;
  itemId: string;
  sourceColumn: ProjectBoardColumn;
}

export function resolveStandardCloudBoardDrop<
  T extends StandardCloudBoardItem,
>({
  activeItemId,
  beforeItemId,
  columnDropKey,
  columns,
  extensions,
  groupBy,
  items,
  sourceColumnKey,
  targetParentId,
  projectHierarchy,
}: {
  activeItemId: string;
  beforeItemId: string | null;
  columnDropKey: string | null;
  columns: ProjectBoardColumn[];
  extensions: Pick<StandardCloudBoardHostExtensions<T>, "noTagGroupValue">;
  groupBy: ProjectBoardGroupBy;
  items: T[];
  sourceColumnKey: string;
  targetParentId?: string | null;
  projectHierarchy?: ReadonlyMap<string, T>
}): StandardCloudBoardDrop | null {
  const sourceColumn = columns.find((column) => column.key === sourceColumnKey);
  const column = columns.find((column) => column.key === columnDropKey);
  const item = items.find((item) => item.id === activeItemId);
  if (
    !sourceColumn ||
    !column ||
    !item ||
    (targetParentId !== undefined && item.parent_id !== targetParentId) ||
    !matchesStandardCloudBoardColumn(item, sourceColumn, groupBy, extensions)
  )
    return null;
  if (beforeItemId === activeItemId && sourceColumn.key === column.key)
    return null;
  const target = beforeItemId
    ? items.find((item) => item.id === beforeItemId)
    : null;
  if (
    beforeItemId &&
    (!target ||
      target.cloud_project_id !== item.cloud_project_id ||
      !matchesStandardCloudBoardColumn(target, column, groupBy, extensions))
  )
    return null;
  if (target && target.parent_id !== item.parent_id) {
    // A flat root can mix sibling groups. A field change still applies, but
    // the other group's card cannot serve as a persisted position anchor.
    if (
      targetParentId !== undefined ||
      sourceColumn.key === column.key ||
      !isBoardRoot(item.parent_id, projectHierarchy) ||
      !isBoardRoot(target.parent_id, projectHierarchy)
    )
      return null
    beforeItemId = null
  }
  return {
    beforeItemId: beforeItemId === activeItemId ? null : beforeItemId,
    column,
    itemId: activeItemId,
    sourceColumn,
  };
}

export interface StandardCloudBoardControllerOptions<
  T extends StandardCloudBoardItem,
> extends ProjectBoardStateOptions {
  baseBoardStatusGrouping?: boolean;
  view?: SavedBoardView | null;
  statuses?: readonly import('../types').CollaborationStatus[]
  currentUserId?: import("../issueParticipation").IssueParticipationViewer;
  tagFilter?: readonly string[];
  createColumns(groupBy: ProjectBoardGroupBy): ProjectBoardColumn[];
  currentParentId?: string | null;
  supportsOrder?: boolean;
  extensions: StandardCloudBoardHostExtensions<T>;
  items: T[];
  hierarchyItems?: T[];
  /** Only complete sources can distinguish a foreign parent from an unloaded page for moves. */
  hierarchyComplete?: boolean
  onCurrentParentIdChange?(parentId: string | null): void;
  tagLimitError: string;
  onMove(
    item: T,
    column: ProjectBoardColumn,
    beforeItemId: string | null,
    mutation: StandardCloudBoardMutation<T>,
  ): Promise<void | boolean> | void;
}

export type StandardCloudBoardMutation<T extends StandardCloudBoardItem> = (
  | {
      kind: "status";
      optimisticItems: T[];
      status: string;
    }
  | {
      kind: "priority";
      optimisticItems: T[];
      priority: string;
    }
  | {
      kind: "assignee";
      assigneeId: string | null;
      assigneeType: "user" | "agent" | "team" | null;
      optimisticItems: T[];
    }
  | {
      kind: "tag";
      optimisticItems: T[];
      tags: string[];
    }
  | { kind: "reorder"; optimisticItems: T[] }
) & { position?: ProjectBoardPosition };

export interface StandardCloudBoardMutationUpdate {
  position?: ProjectBoardPosition;
  assignee_agent_id?: string | null;
  assignee_team_id?: number | null;
  assignee_user_id?: number | null;
  priority?: string;
  status?: string;
  tags?: string[];
}

export interface StandardCloudBoardMutationCommands<
  T extends StandardCloudBoardItem,
  TUpdate extends StandardCloudBoardMutationUpdate,
> {
  assign?(
    item: T,
    input: {
      assigneeId: string;
      assigneeType: "user" | "agent" | "team";
      notifyAssignee: boolean;
      position?: ProjectBoardPosition;
    },
  ): Promise<T>;
  refreshOrder?(item: T): Promise<void>;
  update(item: T, input: TUpdate): Promise<T>;
}

export function standardCloudBoardMutationUpdate<
  T extends StandardCloudBoardItem,
>(mutation: StandardCloudBoardMutation<T>): StandardCloudBoardMutationUpdate {
  if (mutation.kind === "reorder") return {};
  if (mutation.kind === "status") return { status: mutation.status };
  if (mutation.kind === "priority") return { priority: mutation.priority };
  if (mutation.kind === "assignee") {
    return {
      assignee_user_id:
        mutation.assigneeType === "user" ? Number(mutation.assigneeId) : null,
      assignee_agent_id:
        mutation.assigneeType === "agent" ? mutation.assigneeId : null,
      assignee_team_id:
        mutation.assigneeType === "team" ? Number(mutation.assigneeId) : null,
    };
  }
  return { tags: mutation.tags };
}

export async function executeStandardCloudBoardMutation<
  T extends StandardCloudBoardItem,
  TUpdate extends StandardCloudBoardMutationUpdate,
>({
  additionalUpdate,
  commands,
  item,
  mutation,
  notifyAssignee = true,
}: {
  additionalUpdate?: Omit<TUpdate, keyof StandardCloudBoardMutationUpdate>;
  commands: StandardCloudBoardMutationCommands<T, TUpdate>;
  item: T;
  mutation: StandardCloudBoardMutation<T>;
  notifyAssignee?: boolean;
}): Promise<T> {
  const standardUpdate = standardCloudBoardMutationUpdate(mutation);
  const position = mutation.position;
  if (position && !commands.refreshOrder)
    throw new Error("Board moves require persisted-order refresh");
  const updated =
    mutation.kind === "assignee" &&
    mutation.assigneeType &&
    mutation.assigneeId &&
    commands.assign
      ? await commands.assign(item, {
          assigneeId: mutation.assigneeId,
          assigneeType: mutation.assigneeType,
          notifyAssignee,
          ...(position ? { position } : {}),
        })
      : await commands.update(item, {
          ...additionalUpdate,
          ...standardUpdate,
          ...(position ? { position } : {}),
        } as TUpdate);
  if (position) await commands.refreshOrder!(updated);
  return updated;
}

export function resolveStandardCloudBoardGroupMutation<
  T extends StandardCloudBoardItem,
>({
  column,
  groupBy,
  item,
  items,
  sourceColumn,
  extensions,
}: {
  column: ProjectBoardColumn;
  groupBy: ProjectBoardGroupBy;
  item: T;
  items: T[];
  sourceColumn: ProjectBoardColumn;
  extensions: Pick<StandardCloudBoardHostExtensions<T>, "noTagGroupValue">;
}): StandardCloudBoardMutation<T> | null {
  const type = column.type ?? groupBy;
  if (
    type === "unmatched" &&
    column.unmatchedColumns?.some(
      (lane) => lane.type === "status" && lane.groupValue === item.status,
    )
  )
    return null;
  if (type === "status") {
    return {
      kind: "status",
      status: column.groupValue,
      optimisticItems: items.map((candidate) =>
        candidate.id === item.id
          ? { ...candidate, status: column.groupValue }
          : candidate,
      ),
    };
  }
  if (type === "priority") {
    return {
      kind: "priority",
      optimisticItems: items.map((candidate) =>
        candidate.id === item.id
          ? { ...candidate, priority: column.groupValue }
          : candidate,
      ),
      priority: column.groupValue,
    };
  }
  if (type === "assignee") {
    const [type, id] = column.groupValue.includes(":")
      ? column.groupValue.split(":", 2)
      : ["user", column.groupValue];
    const assigneeType =
      id && (type === "user" || type === "agent" || type === "team")
        ? type
        : null;
    const assigneeId = assigneeType ? id : null;
    return {
      kind: "assignee",
      assigneeId,
      assigneeType,
      optimisticItems: items.map((candidate) =>
        candidate.id === item.id
          ? {
              ...candidate,
              assignee_user_id:
                assigneeType === "user" ? Number(assigneeId) : null,
              assignee_agent_id: assigneeType === "agent" ? assigneeId : null,
              assignee_team_id:
                assigneeType === "team" ? Number(assigneeId) : null,
            }
          : candidate,
      ),
    };
  }
  const sourceType = sourceColumn.type ?? groupBy;
  const stageTags = new Set(
    column.unmatchedColumns
      ?.filter((lane) => lane.type === "tag")
      .map((lane) => lane.groupValue),
  );
  const tags =
    type === "unmatched"
      ? item.tags.filter((tag) => !stageTags.has(tag))
      : column.groupValue === (extensions.noTagGroupValue ?? "")
        ? []
        : [
            ...new Set([
              ...item.tags.filter(
                (tag) =>
                  sourceType !== "tag" || tag !== sourceColumn.groupValue,
              ),
              column.groupValue,
            ]),
          ];
  if (
    type === "unmatched" &&
    !matchesBoardView({ tags }, { filter: column.unmatchedFilter })
  )
    return null;
  return {
    kind: "tag",
    optimisticItems: items.map((candidate) =>
      candidate.id === item.id ? { ...candidate, tags } : candidate,
    ),
    tags,
  };
}

export function resolveStandardCloudBoardMutation<
  T extends StandardCloudBoardItem,
>({
  manualSort = false,
  supportsOrder = true,
  extensions = {},
  ...input
}: {
  beforeItemId: string | null;
  column: ProjectBoardColumn;
  groupBy: ProjectBoardGroupBy;
  item: T;
  items: T[];
  sourceColumn: ProjectBoardColumn;
  manualSort?: boolean;
  supportsOrder?: boolean;
  extensions?: Pick<StandardCloudBoardHostExtensions<T>, "noTagGroupValue">;
}): StandardCloudBoardMutation<T> | null {
  if (
    !matchesStandardCloudBoardColumn(
      input.item,
      input.sourceColumn,
      input.groupBy,
      extensions,
    )
  )
    return null;
  const sameColumn = input.sourceColumn.key === input.column.key;
  if (
    (input.sourceColumn.type ?? input.groupBy) !==
      (input.column.type ?? input.groupBy) &&
    matchesStandardCloudBoardColumn(
      input.item,
      input.column,
      input.groupBy,
      extensions,
    )
  )
    return null;
  if (sameColumn && !supportsOrder) return null;
  const mutation: StandardCloudBoardMutation<T> | null = sameColumn
    ? manualSort
      ? { kind: "reorder", optimisticItems: input.items }
      : null
    : resolveStandardCloudBoardGroupMutation({ ...input, extensions });
  if (!mutation || !supportsOrder) return mutation;

  // One canonical sibling order spans statuses and is projected into every grouping.
  // Unrelated siblings keep their relative order, including cards hidden by filters.
  const siblings = mutation.optimisticItems
    .filter(
      (candidate) =>
        candidate.parent_id === input.item.parent_id &&
        candidate.cloud_project_id === input.item.cloud_project_id,
    )
    .sort((a, b) => compareProjectBoardItems(a, b, []));
  const remaining = siblings.filter(
    (candidate) => candidate.id !== input.item.id,
  );
  const lane = remaining.filter((candidate) =>
    matchesStandardCloudBoardColumn(
      candidate,
      input.column,
      input.groupBy,
      extensions,
    ),
  );
  const beforeItemId = manualSort ? input.beforeItemId : null;
  if (beforeItemId && !lane.some((candidate) => candidate.id === beforeItemId))
    return null;
  const insertion = beforeItemId
    ? remaining.findIndex((candidate) => candidate.id === beforeItemId)
    : lane.length
      ? remaining.findIndex((candidate) => candidate.id === lane.at(-1)!.id) + 1
      : remaining.length;
  const moved = siblings.find((candidate) => candidate.id === input.item.id)!;
  remaining.splice(insertion, 0, moved);
  if (
    sameColumn &&
    remaining.every((candidate, index) => candidate.id === siblings[index].id)
  )
    return null;
  const positions = new Map(
    remaining.map((candidate, index) => [candidate.id, index]),
  );
  return {
    ...mutation,
    position: { beforeItemId: remaining[insertion + 1]?.id ?? null },
    optimisticItems: mutation.optimisticItems.map((candidate) =>
      positions.has(candidate.id)
        ? { ...candidate, sort_order: positions.get(candidate.id)! }
        : candidate,
    ),
  };
}

export function useStandardCloudBoardController<
  T extends StandardCloudBoardItem,
>({
  baseBoardStatusGrouping = false,
  createColumns,
  currentParentId: controlledCurrentParentId,
  extensions,
  items,
  hierarchyItems = items,
  hierarchyComplete = false,
  onCurrentParentIdChange,
  onMove,
  supportsOrder = true,
  tagLimitError,
  view,
  statuses,
  currentUserId,
  tagFilter,
  ...stateOptions
}: StandardCloudBoardControllerOptions<T>) {
  const boardState = useProjectBoardState(
    baseBoardStatusGrouping
      ? { ...stateOptions, fixedGroupBy: "status" }
      : stateOptions,
  );
  const [activeDragItemId, setActiveDragItemId] = useState<string | null>(null);
  const [activeSourceColumnKey, setActiveSourceColumnKey] = useState<
    string | null
  >(null);
  const [lastMove, setLastMove] = useState<{
    itemId: string;
    columnKey: string;
    groupBy: ProjectBoardGroupBy
    scope?: string;
  } | null>(null);
  const [moveError, setMoveError] = useState<{ message: string; scope?: string } | null>(null)
  const [uncontrolledCurrentParentId, setUncontrolledCurrentParentId] =
    useState<string | null>(null);
  const currentParentId =
    controlledCurrentParentId === undefined
      ? uncontrolledCurrentParentId
      : controlledCurrentParentId;
  const setCurrentParentId = useCallback(
    (parentId: string | null) => {
      if (controlledCurrentParentId === undefined) {
        setUncontrolledCurrentParentId(parentId);
      }
      onCurrentParentIdChange?.(parentId);
    },
    [controlledCurrentParentId, onCurrentParentIdChange],
  );
  const columns = useMemo(
    () => view
      ? savedBoardColumns(view, statuses ?? [], createColumns('status'))
      : createColumns(boardState.groupBy),
    [boardState.groupBy, createColumns, view, statuses]
  )
  const byId = useMemo(() => indexBoardParents(hierarchyItems), [hierarchyItems])
  const projectHierarchy = hierarchyComplete ? byId : undefined
  const isRootItem = useCallback(
    (item: Pick<StandardCloudBoardItem, 'parent_id'>) => isBoardRoot(item.parent_id, projectHierarchy),
    [projectHierarchy]
  )
  const currentParent = currentParentId ? (byId.get(currentParentId) ?? null) : null
  const breadcrumb = useMemo(
    () => buildStandardCloudBoardBreadcrumb(byId, currentParentId),
    [currentParentId, byId]
  )

  const moveItem = useCallback(
    (
      itemId: string,
      column: ProjectBoardColumn,
      beforeItemId: string | null,
      sourceColumn: ProjectBoardColumn,
    ) => {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) return;
      const manualSort = boardState.getColumnSort(column.key).length === 0;
      const targetBeforeItemId = manualSort ? beforeItemId : null;
      const mutation = resolveStandardCloudBoardMutation({
        beforeItemId: targetBeforeItemId,
        column,
        groupBy: boardState.groupBy,
        item,
        items,
        manualSort,
        supportsOrder,
        extensions,
        sourceColumn,
      });
      if (mutation) {
        setLastMove(null);
        if (mutation.kind === "tag" && hasTooManyTags(mutation.tags)) {
          setMoveError({
            message: tagLimitError,
            scope: stateOptions.viewScope,
          });
          return;
        }
        setMoveError(null);
        void Promise.resolve(onMove(item, column, targetBeforeItemId, mutation))
          .then((result) => {
            if (result !== false)
              setLastMove({
                itemId,
                columnKey: column.key,
                groupBy: boardState.groupBy,
                scope: stateOptions.viewScope,
              });
          })
          .catch((cause) =>
            setMoveError({
              message: cause instanceof Error ? cause.message : String(cause),
              scope: stateOptions.viewScope,
            }),
          );
      }
    },
    [
      boardState.groupBy,
      boardState.getColumnSort,
      extensions,
      items,
      onMove,
      supportsOrder,
      tagLimitError,
      stateOptions.viewScope,
    ],
  );

  const moveDroppedItem = useCallback(
    ({
      activeItemId,
      beforeItemId,
      columnDropKey,
      sourceColumnKey,
      groupBy,
      targetParentId,
    }: {
      activeItemId: string | null;
      beforeItemId: string | null;
      columnDropKey: string | null;
      sourceColumnKey: string | undefined;
      groupBy: ProjectBoardGroupBy | undefined;
      targetParentId?: string | null;
    }) => {
      if (!activeItemId || !sourceColumnKey || groupBy !== boardState.groupBy)
        return;
      const drop = resolveStandardCloudBoardDrop({
        activeItemId,
        beforeItemId,
        columnDropKey,
        columns,
        extensions,
        groupBy: boardState.groupBy,
        items,
        sourceColumnKey,
        targetParentId,
        projectHierarchy,
      });
      if (drop)
        moveItem(
          drop.itemId,
          drop.column,
          drop.beforeItemId,
          drop.sourceColumn,
        );
    },
    [boardState.groupBy, columns, extensions, items, moveItem, projectHierarchy],
  );

  const hierarchy = useMemo(() => {
    const hasColumn = view && boardViewMembership(view)
    const visible = items.filter(
      item =>
        (!hasColumn || hasColumn(item)) &&
        matchesBoardView(item, view, currentUserId) &&
        (!tagFilter?.length || tagFilter.some(tag => item.tags.includes(tag)))
    )
    return indexBoardHierarchy(visible)
  }, [items, view, tagFilter, currentUserId])
  const { groupBy, groupFilter, query } = boardState
  const columnByKey = useMemo(() => new Map(columns.map(column => [column.key, column])), [columns])
  const selectedColumn = groupFilter ? columnByKey.get(groupFilter) : null
  const { layer, hiddenByColumn } = useMemo(() => {
    const search = query.trim().toLocaleLowerCase()
    if (!search && !groupFilter) return { layer: hierarchy.layer(currentParentId), hiddenByColumn: 0 }
    if (groupFilter && !selectedColumn) {
      return {
        layer: [],
        hiddenByColumn: currentParentId === null ? hierarchy.size : hierarchy.direct(currentParentId).length,
      }
    }
    let hiddenByColumn = 0
    const matching = hierarchy.layer(currentParentId, item => {
      if (selectedColumn && !matchesStandardCloudBoardColumn(item, selectedColumn, groupBy, extensions)) {
        hiddenByColumn++
        return false
      }
      return matchesBoardSearch(item, search, extensions)
    })
    return { layer: matching, hiddenByColumn }
  }, [hierarchy, currentParentId, extensions, groupBy, groupFilter, query, selectedColumn])
  const getColumnItems = useCallback(
    (
      column: ProjectBoardColumn,
      state: ProjectBoardStatePort,
      parentId?: string | null,
    ) =>
      filterStandardCloudBoardItems({
        column,
        extensions,
        items: parentId === undefined ? layer : hierarchy.direct(parentId),
        state: parentId === undefined ? { ...state, query: '' } : state,
      }),
    [extensions, hierarchy, layer],
  );

  return {
    activeDragItemId,
    activeSourceColumnKey,
    setActiveSourceColumnKey,
    getDropFeedback(translate: CollaborationTranslate, title: (item: T) => string) {
      if (!lastMove || lastMove.scope !== stateOptions.viewScope || lastMove.groupBy !== groupBy) return null
      const { itemId, columnKey } = lastMove
      const item = byId.get(itemId)
      const column = columnByKey.get(columnKey)
      if (!item || !column || !matchesStandardCloudBoardColumn(item, column, groupBy, extensions)) return null
      const message = translate('todo.board_drop_success', undefined, { title: title(item), action: column.label })
      return { itemId, columnKey, message }
    },
    moveError:
      moveError?.scope === stateOptions.viewScope
        ? (moveError?.message ?? null)
        : null,
    breadcrumb,
    columns,
    currentParent,
    currentParentId,
    isRootItem,
    layerCount: layer.length,
    hiddenByColumn,
    getColumnItems,
    moveItem,
    moveDroppedItem,
    setActiveDragItemId,
    setCurrentParentId,
    state: boardState,
  };
}
