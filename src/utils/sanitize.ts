/**
 * 凭据与签名链接脱敏。
 * Harness Bench 明确要求：输出与日志中不得出现凭据和带签名的链接。
 */

/** 运行期登记的密钥，出现即抹掉 */
const registeredSecrets = new Set<string>();

/** 登记一个需要脱敏的敏感值（如 Runner 下发的 --key） */
export function registerSecret(value: string | undefined | null): void {
  const secret = (value ?? '').trim();
  if (secret.length >= 8) registeredSecrets.add(secret);
}

/** 抹掉文本中的 key / token / Bearer 凭据 */
export function redact(input: string): string {
  let text = String(input ?? '');
  for (const secret of registeredSecrets) {
    if (secret) text = text.split(secret).join('***');
  }
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/tvly-[A-Za-z0-9_-]{8,}/g, 'tvly-***')
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/g, 'Bearer ***');
}

/** 需要从 URL 查询串里剔除的签名类参数 */
const SIGNED_PARAM = new RegExp(
  '^(' +
    [
      'code',
      'authcode',
      'sign',
      'signature',
      'token',
      'access_token',
      'refresh_token',
      'x-amz-signature',
      'x-amz-credential',
      'x-amz-security-token',
      'x-amz-date',
      'expires',
      'preview',
      'apikey',
      'api_key',
      'secret',
      'nonce',
    ].join('|') +
    ')$',
  'i',
);

/** 去掉 URL 上的签名参数，其余部分保留，便于回溯来源 */
export function sanitizeUrl(input: string): string {
  try {
    const url = new URL(input);
    const drop: string[] = [];
    url.searchParams.forEach((_value, key) => {
      if (SIGNED_PARAM.test(key)) drop.push(key);
    });
    for (const key of drop) url.searchParams.delete(key);
    return url.toString();
  } catch {
    return redact(input);
  }
}
