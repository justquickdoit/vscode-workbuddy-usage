/** 统一各展示端（状态栏、悬浮窗、侧边栏面板）的数值格式，避免同一指标出现不同精度。 */

/** 积分金额：统一保留两位小数。 */
export function formatCredit(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(2);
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
