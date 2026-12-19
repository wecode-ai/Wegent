export const HTTP_ERRORS = {
  invalid_request: '配置内容无效，请检查服务字段后重试。',
  invalid_config: '本机配置无效，请检查配置文件后重试。',
  invalid_provider: '服务不存在，请重新选择服务。',
  default_provider_invalid: '默认服务配置不完整，请编辑该服务，或更换默认服务后保存。',
  configuration_required: '本机凭据或环境变量未配置，请补全后重试。',
  identity_required: '此服务需要任务身份，请在已登录的 Wework 任务中使用。',
  storage_error: '本机配置无法写入，请检查配置目录后重试。',
  request_forbidden: '来源校验未通过，请从 Wework 重新打开配置页。',
  session_expired: '配置窗口已失效，请从 Wework 重新打开。',
  network_error: '无法连接本机配置服务，请检查本机连接或从 Wework 重新打开设置。',
  invalid_response: '本机配置服务返回的内容无效，请从 Wework 重新打开设置。',
  settings_error: '本机配置操作失败，请检查配置文件或重新打开设置。',
}
export const FIELDS = {
  id: '服务 ID',
  previous_id: '当前服务',
  adapter: '接口类型',
  model: '模型',
  base_url: '接口地址',
  auth: '认证方式',
  api_key: 'API Key',
  defaults: '默认生图参数',
  mapping: 'JSON 接口映射',
  headers: '附加请求头',
  header_env: '请求头环境变量绑定',
  default_provider: '默认服务',
}
export const REASONS = {
  required: '不能为空，请填写后保存。',
  text_too_long: '内容过长，请缩短后保存。',
  text_invalid: '不能包含空字符，请检查后重试。',
  adapter_invalid: '请选择 OpenAI Images、Seedream 或自定义 JSON API。',
  auth_invalid: '请选择 API Key 或不使用 Bearer Key。',
  object_required: '必须是 JSON 对象，例如 {}，不能使用数组或其他值。',
  json_invalid: 'JSON 格式有误，请检查引号、逗号和括号。',
  credentials_forbidden: '不能包含密钥或认证字段，请改用 API Key 或环境变量绑定。',
  header_invalid: '请求头名称或值无效，不能包含换行或空字符。',
  environment_name_invalid: '请填写合法环境变量名，例如 IMAGE_PROJECT，不能包含空格。',
  duplicate_provider: '已存在，请改用其他 ID 或选择该服务编辑。',
  provider_missing: '原服务已不存在，请重新选择服务或新增服务。',
  default_missing: '不存在，请选择已有服务或当前正在保存的服务。',
  auth_key_mismatch: '当前不使用 Bearer Key，请清空 Key 或切换认证方式。',
  api_key_invalid: '密钥格式无效或过长，不能包含换行或空字符。',
  url_invalid: '不是有效的接口地址，请填写完整 URL。',
  url_components: '地址不能包含账号密码、查询参数或片段，请填写服务根地址。',
  url_scheme: '需使用 HTTPS；本机回环地址也可使用 HTTP。',
  template_invalid: '占位符不受支持；任务用户名请使用完整的 {{user.name}}。',
  environment_missing: '绑定的环境变量未设置，请在本机运行环境中配置。',
  credential_file_unavailable: '凭据文件不可读，请检查权限或重新填写 API Key。',
  api_key_missing: '请填写 API Key，或保留有效的本机凭据配置。',
  mapping_invalid: '映射配置无效，请检查生成、编辑和返回字段的映射。',
  identity_required: '需要当前任务身份；可先保存配置，再在已登录的 Wework 任务中使用。',
  file_permissions: '没有写入权限，请检查本机配置目录和文件权限。',
  disk_full: '磁盘空间或配额不足，请释放空间后再保存。',
  storage_unavailable: '配置目录或文件不可用，请检查本机配置路径。',
  request_too_large: '配置内容超过 64 KiB，请精简 JSON 内容后保存。',
}

export function settingsErrorResponse(code, field, reason, detailField) {
  const safeCode = Object.hasOwn(HTTP_ERRORS, code) ? code : 'settings_error'
  const safeField = Object.hasOwn(FIELDS, field) ? field : null
  const safeReason = Object.hasOwn(REASONS, reason) ? reason : null
  const safeDetail =
    safeCode === 'default_provider_invalid' && Object.hasOwn(FIELDS, detailField)
      ? detailField
      : null
  const label = safeDetail || safeField
  return {
    error:
      (label ? FIELDS[label] + '：' : '') +
      (safeReason ? REASONS[safeReason] : HTTP_ERRORS[safeCode]),
    code: safeCode,
    ...(safeField ? { field: safeField } : {}),
    ...(safeReason ? { reason: safeReason } : {}),
    ...(safeDetail ? { detail_field: safeDetail } : {}),
  }
}
