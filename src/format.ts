/** 统一各展示端（状态栏、悬浮窗、侧边栏面板）的数值格式，避免同一指标出现不同精度。 */

/** 积分金额：统一保留两位小数。 */
export function formatCredit(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(2);
}

/** 每积分对应的人民币价值（元）。 */
export const CNY_PER_CREDIT = 0.014;

/**
 * 把积分折算为人民币价值字符串，如 4.27 分 → "¥0.05978"。
 * 积分为 0 或无效时返回空字符串，便于调用方隐藏括号以避免无意义显示。
 */
export function formatCreditCny(value: number): string {
  const n = Number.isFinite(value) ? value : 0;
  if (n <= 0) {
    return '';
  }
  return `¥${(n * CNY_PER_CREDIT).toFixed(5)}`;
}

/** 生成带括号的人民币后缀，如 "(¥0.05978)"；积分为 0 时返回空字符串。 */
export function creditCnySuffix(value: number): string {
  const cny = formatCreditCny(value);
  return cny ? `(${cny})` : '';
}

/** 百分比：统一保留一位小数。 */
export function formatPercent(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `${safe.toFixed(1)}%`;
}

/** Token 紧凑显示：K/M 保留一位小数，其余取整。 */
export function compact(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1)}M`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1)}K`;
  }
  return String(Math.round(safe));
}
