import { useEffect, useState } from 'react'
import type { AppPlatform } from '../shared/api'

export type FormFactor = 'desktop' | 'tablet' | 'phone'

export function isMobilePlatform(platform: AppPlatform | undefined): boolean {
  return platform === 'ios' || platform === 'ipados' || platform === 'android'
}

export function isWebPlatform(platform: AppPlatform | undefined): boolean {
  return platform === 'web'
}

export function isAppleMobile(platform: AppPlatform | undefined): boolean {
  return platform === 'ios' || platform === 'ipados'
}

export function isAppleTouchBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

export function isCoarsePointer(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) return true
  return typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0 && /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(navigator.userAgent || '')
}

export function resolveFormFactor(platform: AppPlatform, width: number, height: number): FormFactor {
  if (platform === 'web') {
    const shortSide = Math.min(width, height)
    if (width < 600 || (isCoarsePointer() && shortSide < 600)) return 'phone'
    if (isCoarsePointer() && shortSide >= 600) return 'tablet'
    return 'desktop'
  }
  if (!isMobilePlatform(platform)) return 'desktop'
  if (platform === 'ipados') return width < 600 ? 'phone' : 'tablet'
  const shortSide = Math.min(width, height)
  // Phones stay in phone layout even in landscape (e.g. 844x390 iPhone, 915x412 Android).
  if (shortSide < 600) return 'phone'
  return 'tablet'
}

export function isCompactLayout(platform: AppPlatform | undefined): boolean {
  if (!platform) return false
  if (isMobilePlatform(platform)) return true
  if (platform !== 'web' || typeof window === 'undefined') return false
  return resolveFormFactor(platform, window.innerWidth, window.innerHeight) !== 'desktop'
}

export function useDeviceLayout(platform: AppPlatform): FormFactor {
  const [formFactor, setFormFactor] = useState<FormFactor>(() => {
    if (typeof window === 'undefined') return isMobilePlatform(platform) ? 'phone' : 'desktop'
    return resolveFormFactor(platform, window.innerWidth, window.innerHeight)
  })

  useEffect(() => {
    const update = () => {
      const next = resolveFormFactor(platform, window.innerWidth, window.innerHeight)
      setFormFactor(prev => (prev === next ? prev : next))
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [platform])

  return formFactor
}
