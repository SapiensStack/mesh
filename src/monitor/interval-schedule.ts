/** 可停止的相对间隔调度句柄，供 reminder/report 注销时统一清理。 */
export type IntervalScheduleHandle = {
  stop: () => void
}

type Timer = ReturnType<typeof setTimeout>

/** 将配置中的分钟间隔转换为毫秒，并在入口处拦截非法间隔。 */
export function intervalMinutesToMs(intervalMinutes: number): number {
  // 间隔必须是有限正数；0、负数、NaN 都会导致定时器行为不可控。
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) {
    throw new Error(`intervalMinutes must be a positive number: ${intervalMinutes}`)
  }
  return Math.round(intervalMinutes * 60 * 1000)
}

/**
 * 计算距离下一个「startedAt + n * intervalMs」触发点还剩多久。
 *
 * 这用于避免墙钟语义：10:29 开始、30 分钟间隔时，下一次应是 10:59。
 */
export function nextDelayFromStart(now: number, startedAt: number, intervalMs: number): number {
  // workflow 开始时间必须来自实例创建时间；非法值直接暴露调用方问题。
  if (!Number.isFinite(startedAt) || startedAt <= 0) {
    throw new Error(`startedAt must be a positive timestamp: ${startedAt}`)
  }
  // 间隔毫秒必须为正，否则无法计算下一个相对 tick。
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`intervalMs must be a positive number: ${intervalMs}`)
  }

  const elapsed = now - startedAt
  // 当前时间早于 startedAt 时，说明系统时间或恢复输入异常；仍按第一个 tick 对齐。
  if (elapsed < 0) return -elapsed + intervalMs

  const remainder = elapsed % intervalMs
  // 恰好落在 tick 上时不立即补发，避免注册瞬间重复发送；等待下一个完整间隔。
  return remainder === 0 ? intervalMs : intervalMs - remainder
}

/**
 * 注册一个按 workflow 开始时间对齐的周期任务。
 *
 * 先用 setTimeout 等到下一个对齐点，再用 setInterval 保持后续固定间隔。
 */
export function scheduleAlignedInterval(
  startedAt: number,
  intervalMinutes: number,
  callback: () => void | Promise<void>,
): IntervalScheduleHandle {
  const intervalMs = intervalMinutesToMs(intervalMinutes)
  let interval: Timer | undefined

  // 第一次触发必须按 startedAt 对齐，而不是从当前注册时间开始计时。
  const timeout = setTimeout(() => {
    void callback()
    // 第一次对齐后，后续 tick 间隔固定为 intervalMs。
    interval = setInterval(() => {
      void callback()
    }, intervalMs)
  }, nextDelayFromStart(Date.now(), startedAt, intervalMs))

  return {
    stop: () => {
      // timeout 和 interval 可能只创建了其中一个，因此停止时都做幂等清理。
      clearTimeout(timeout)
      if (interval) clearInterval(interval)
    },
  }
}

/**
 * 解析提醒间隔配置。
 *
 * reminder 可省略 intervalMinutes 并使用默认值；reportConfig 由上层校验保证必填。
 */
export function resolveIntervalMinutes(
  config: { intervalMinutes?: number },
  defaultIntervalMinutes: number,
): number {
  // 显式配置优先。
  if (config.intervalMinutes !== undefined) return config.intervalMinutes
  // 未配置时使用调用方提供的默认间隔，当前主要用于 reminder 默认 30 分钟。
  return defaultIntervalMinutes
}
