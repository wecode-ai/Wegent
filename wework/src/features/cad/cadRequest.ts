import type { RuntimeAdditionalContext } from '@/types/api'
import instructions from '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/3d-modeling/SKILL.md?raw'
import plate from '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/3d-modeling/plate.cad.json?raw'

// Only classify a short user-authored request, never tool output or the conversation history.
export function isCadRequest(text: string) {
  const lead = text.slice(0, 512).trim()
  if (/^\[?\$wework-runtime:3d-modeling\b/i.test(lead)) return true
  if (
    /^(?:请问|怎么|如何|为什么|介绍|解释|不要|不用|别|how |why |explain |what |do not |don't |[>~])|(?:请勿|不要|无需|不用|不需要)(?:再|进行)?(?:生成|制作|建模)|\bwithout (?:creating|building|modeling)\b/i.test(
      lead
    )
  )
    return false
  if (
    /^(?:请用 3D 建模工具创建|请先读取模型「|请根据下列双孔板示例|Use 3D modeling|Read the latest design in|Create an editable \.cad\.json)/i.test(
      lead
    )
  )
    return true
  if (
    /(?:建模|模型|3d)\s*(?:工具|软件|插件|功能|教程|面板|按钮|界面)|\b(?:viewer|plugin|tutorial|software|app|website)\b/i.test(
      lead
    )
  )
    return false
  const create =
    /(?:设计|制作|创建|生成|建模|建一?个|做|画|修改|调整|\b(?:design|model|make|create|build|generate|revise|modify)\b)/i.test(
      lead
    )
  if (!create) return false
  if (
    /\.cad\.json\b|3d\s*(?:建模|打印|模型|model|print)|三维(?:建模|模型)|\bCAD\s+model\b/i.test(
      lead
    )
  )
    return true
  const dimensions =
    /\d\s*(?:mm\b|cm\b|毫米|厘米|[×x*]\s*\d)|孔距|孔径|壁厚|\b(?:bore|pitch|diameter)\b/i.test(lead)
  const part =
    /孔|安装板|底板|支架|垫片|法兰|零件|齿轮|外壳|圆柱|长方体|立方体|盒子|\b(?:holes?|plate|bracket|flange|spacer|part|gear|enclosure|cylinder|box|cube)\b/i.test(
      lead
    )
  return part && (dimensions || /建模|\bmodel\b/i.test(lead))
}

// Supply the same design contract even during the first turn, when the runtime plugin
// cache may still be waiting for an idle executor. No plugin lookup on the send path.
export function withCadContext(text: string, current?: RuntimeAdditionalContext) {
  if (!isCadRequest(text)) return current
  return {
    ...current,
    weworkCad: {
      kind: 'application' as const,
      value: [
        'For this physical design request use the Wework 3D panel. Deliver an editable .cad.json file with a Markdown link even when also exporting STEP or STL. Respect explicit format restrictions. The bundled modeling guide and its plate example follow.',
        instructions,
        plate,
      ].join('\n\n'),
    },
  }
}
