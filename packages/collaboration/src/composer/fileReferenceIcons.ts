import geometry from "../icons/geometry.json";
import { COMPOSER_SKILL_ICON_PATHS } from "./composerSkillIconPaths";

const { fold, sheet } = geometry;
const documentOutline = sheet + fold;
export const PENCIL_SKILL_ICON_PATHS = [
  "M4 20l1-5L16 4q1.5-1.5 3 .1l.9.9q1.6 1.5.1 3L9 19ZM14 6l4 4",
  "M5 2v6 M2 5h6 M20 14v6 M17 17h6",
] as const;

export function fileReferenceIconPaths(path: string): readonly string[] {
  const name =
    path
      .replaceAll("\\", "/")
      .split("/")
      .at(-1)
      ?.split(/[?#]/, 1)[0]
      .toLowerCase() ?? "";
  if (name === "skill.md") return COMPOSER_SKILL_ICON_PATHS;
  const extension = name.split(".").at(-1);
  if (extension && ["json", "jsonc"].includes(extension))
    return [documentOutline, "M10 11H9v3l-1 1 1 1v3h1 M14 11h1v3l1 1-1 1v3h-1"];
  if (
    extension &&
    ["sh", "bash", "zsh", "ps1", "bat", "cmd"].includes(extension)
  )
    return [documentOutline, "m8 12 3 3-3 3 M13 18h3"];
  if (extension && ["csv", "tsv", "xls", "xlsx", "xlsm"].includes(extension))
    return [documentOutline, "M8 11h8v8H8Z M8 15h8 M12 11v8"];
  if (
    extension &&
    [
      "js",
      "jsx",
      "ts",
      "tsx",
      "py",
      "rs",
      "go",
      "c",
      "cpp",
      "java",
      "html",
      "css",
      "php",
      "rb",
    ].includes(extension)
  )
    return [documentOutline, "m10 12-3 3 3 3 m4-6 3 3-3 3"];
  if (
    extension &&
    ["png", "jpg", "jpeg", "gif", "svg", "webp"].includes(extension)
  )
    return [documentOutline, "M7.5 18l3-4 2.5 2.5 2-2 2 2.5M8.5 10h.1"];
  return [documentOutline, "M8 13h8 M8 17h6"];
}
