import { extra } from '../copy.extra'
import { CustomRoutes, RouteHttpError, routeUrl, type RouteRead } from '../shared/custom-routes'
import type { BrowserHostPlatform } from './native-bridge'
import { getNativeConfigSync, proxyFetch, storageRead, storageWrite } from './native-bridge'
import { mobileSpiders } from './tvbox-runtime'

export const readSpiderRoute: RouteRead = async (url, options) => {
  const response = await proxyFetch(routeUrl(url.href).href, {
    headers: options?.headers ?? { 'User-Agent': 'okhttp/4.12.0' },
    method: options?.method,
    body: options?.body,
    signal: options?.signal,
    timeoutMs: 6500,
    publicOnly: true,
  })
  return { text: response.text, url: routeUrl(response.url), status: response.status, headers: response.headers }
}

export const readRoute: RouteRead = async (url, options) => {
  const response = await readSpiderRoute(url, options)
  if (response.status !== undefined && (response.status < 200 || response.status >= 300)) throw new RouteHttpError(response.status)
  return response
}

export function mobileCustomRoutes(platform: BrowserHostPlatform = getNativeConfigSync().platform) {
  const key = 'custom-routes'
  const spiders = mobileSpiders()
  const jarUnsupportedMessage = platform === 'ios' || platform === 'ipados' ? extra.customRouteJarUnsupportedApple : undefined
  return new CustomRoutes({ read: () => storageRead(key), write: value => storageWrite(key, value) }, readRoute, spiders, {
    jarUnsupportedMessage,
    ...(platform === 'android' ? {} : { customRoutesUnsupportedMessage: extra.customRouteUnsupportedDevice }),
  })
}
