// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveThemeVariables } from "../theme/resolveThemeVariables";

function source(path: string) {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
}

const css =
  source("./task-detail-layout.css") + source("./desktop-issue-detail.css");

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

function installTheme(mode: "light" | "dark") {
  const variables = resolveThemeVariables(mode);
  const resolved = css
    .replace(
      /var\((--[\w-]+)\)/g,
      (match, name: string) => variables[name as keyof typeof variables] ?? match,
    )
    .replace(
      /rgb\((\d+) (\d+) (\d+)(?:\s*\/\s*([\d.]+)(%)?)?\)/g,
      (_match, red: string, green: string, blue: string, alpha: string, percent: string) =>
        alpha === undefined
          ? `rgb(${red}, ${green}, ${blue})`
          : `rgba(${red}, ${green}, ${blue}, ${Number(alpha) / (percent ? 100 : 1)})`,
    );
  const style = document.createElement("style");
  style.textContent = resolved;
  document.head.append(style);
  return variables;
}

function rgb(triplet: string) {
  return `rgb(${triplet.split(" ").join(", ")})`;
}

function cssAlpha(color: string) {
  const trimmed = color.trim();
  if (trimmed === "transparent" || trimmed === "") return 0;
  const slashAlpha = trimmed.match(/\/\s*([\d.]+)(%?)\s*\)/);
  if (slashAlpha) {
    return slashAlpha[2] === "%" ? Number(slashAlpha[1]) / 100 : Number(slashAlpha[1]);
  }
  const channels = trimmed
    .match(/^rgba?\((.*)\)$/)?.[1]
    .split(/[,\s]+/)
    .filter(Boolean);
  if (channels?.length === 4) {
    const alpha = channels[3];
    return Number(alpha.replace("%", "")) / (alpha.endsWith("%") ? 100 : 1);
  }
  return 1;
}

function relativeLuminance(triplet: string) {
  const [red, green, blue] = triplet.split(" ").slice(0, 3).map(Number);
  const channel = (value: number) => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
}

function contrastRatio(foreground: string, background: string) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function replyContextMarkup(taskTitle?: string) {
  return `
    <div class="task-detail-comment-reply-context mx-3 border-b border-border/60 px-1 text-xs text-text-secondary">
      <div class="task-detail-comment-reply-context-row flex min-h-8 items-center gap-2">
        <span>正在回复</span>
        <button data-testid="issue-reply-cancel">×</button>
      </div>
      ${
        taskTitle
          ? `<p data-testid="issue-reply-starts-task-hint">将创建新任务：${taskTitle}</p>`
          : ""
      }
    </div>
  `;
}

function renderDesktopIssueDetail(options: { taskTitle?: string; dialog?: boolean } = {}) {
  const detail = `
    <div class="desktop-issue-detail todo-floating-panel-surface">
      <div class="task-detail-workspace-layout">
        <div class="task-detail-left task-detail-workspace-panel">
          <div class="task-detail-left-inner">
            <section class="task-detail-comments">
              <div class="task-detail-comments-list" data-testid="cloud-task-activity-list">
                <article class="task-detail-comment-root">
                  <div class="task-detail-thread-message">后方消息正文</div>
                  <div class="task-detail-thread-actions">
                    <button>回复</button>
                    <button>复制</button>
                    <button>创建子事项</button>
                    <button>删除</button>
                  </div>
                </article>
              </div>
            </section>
            <footer class="task-detail-comment-bar">
              <div id="issue-reply-composer" data-testid="issue-reply-composer">
                ${replyContextMarkup(options.taskTitle)}
                <div class="task-detail-new-comment" data-testid="task-comment-form">
                  <div class="task-detail-comment-editor"></div>
                </div>
              </div>
            </footer>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.innerHTML = options.dialog
    ? `<div class="independent-issue-dialog">${detail}</div>`
    : detail;
}

describe("desktop Issue reply context surface", () => {
  it.each(["light", "dark"] as const)(
    "keeps the reply preview opaque over scrolled messages in %s mode",
    (mode) => {
      const variables = installTheme(mode);
      renderDesktopIssueDetail();
      const replyContext = document.querySelector<HTMLElement>(
        ".task-detail-comment-reply-context",
      )!;
      const commentBar = document.querySelector<HTMLElement>(
        ".task-detail-comment-bar",
      )!;
      const messageList = document.querySelector<HTMLElement>(
        ".task-detail-comments-list",
      )!;
      const messageActions = document.querySelector<HTMLElement>(
        ".task-detail-thread-actions",
      )!;
      const card = document.querySelector<HTMLElement>(".task-detail-new-comment")!;

      const expectedSurface = rgb(variables["--color-bg-base"]);
      const replyBackground = getComputedStyle(replyContext).backgroundColor;
      expect(cssAlpha(replyBackground), "reply context background").toBe(1);
      expect(replyBackground).toBe(expectedSurface);

      const barBackground = getComputedStyle(commentBar).backgroundColor;
      expect(cssAlpha(barBackground), "comment bar background").toBe(1);
      expect(barBackground).toBe(expectedSurface);

      const barStyle = getComputedStyle(commentBar);
      expect(barStyle.position).toBe("sticky");
      expect(barStyle.borderRadius).toBe("0px");
      const barZIndex = Number.parseInt(barStyle.zIndex, 10);
      const actionsZIndex = Number.parseInt(getComputedStyle(messageActions).zIndex, 10) || 0;
      expect(barZIndex).toBeGreaterThan(0);
      expect(barZIndex).toBeGreaterThan(actionsZIndex);
      expect(
        messageList.compareDocumentPosition(commentBar) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      expect(getComputedStyle(card).backgroundColor).toBe(expectedSurface);
      expect(getComputedStyle(card).borderRadius).toBe("16px");
      expect(getComputedStyle(card).boxShadow).not.toBe("none");

      expect(
        contrastRatio(
          variables["--color-text-secondary"],
          variables["--color-bg-base"],
        ),
      ).toBeGreaterThanOrEqual(4.5);
    },
  );

  it("keeps the reply preview opaque with and without the new-task hint", () => {
    installTheme("light");
    for (const taskTitle of [undefined, "修复引用回复预览条"]) {
      renderDesktopIssueDetail({ taskTitle });
      const replyContext = document.querySelector<HTMLElement>(
        ".task-detail-comment-reply-context",
      )!;
      expect(cssAlpha(getComputedStyle(replyContext).backgroundColor)).toBe(1);
      expect(
        replyContext.querySelector('[data-testid="issue-reply-starts-task-hint"]') !== null,
      ).toBe(Boolean(taskTitle));
      expect(getComputedStyle(replyContext).opacity || "1").toBe("1");
    }
  });

  it("keeps the independent issue dialog comment bar opaque", () => {
    const variables = installTheme("light");
    renderDesktopIssueDetail({ dialog: true });
    const commentBar = document.querySelector<HTMLElement>(
      ".task-detail-comment-bar",
    )!;
    expect(getComputedStyle(commentBar).backgroundColor).toBe(
      rgb(variables["--color-bg-base"]),
    );
    expect(cssAlpha(getComputedStyle(commentBar).backgroundColor)).toBe(1);
  });
});
