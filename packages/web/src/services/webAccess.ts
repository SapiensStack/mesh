export const WFE_WEB_ACCESS_STORAGE_KEY = 'wfe-web-access'
export const WFE_WEB_ACCESS_HEADER = 'x-wfe-web-access'

const WFE_WEB_ACCESS_VALUE = '1'

/** 标记当前浏览器已打开 WFE 自身页面。 */
export function initializeWfeWebAccess(): void {
  localStorage.setItem(WFE_WEB_ACCESS_STORAGE_KEY, WFE_WEB_ACCESS_VALUE)
}

/** 为 WFE 自身页面的只读 API 请求附加访问豁免标记。 */
export function getWfeWebAccessHeaders(): Record<string, string> {
  return localStorage.getItem(WFE_WEB_ACCESS_STORAGE_KEY) === WFE_WEB_ACCESS_VALUE
    ? { [WFE_WEB_ACCESS_HEADER]: WFE_WEB_ACCESS_VALUE }
    : {}
}
