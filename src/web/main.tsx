import '../mobile/compat'
import '@fontsource-variable/inter'
import '../mobile/styles.css'

declare function pandaBootFailed(): void

const bootPanel = document.querySelector('.web-boot')
let root: import('react-dom/client').Root | undefined
let failed = false

function showBootError() {
  if (failed) return
  failed = true
  root?.unmount()
  root = undefined
  const container = document.getElementById('root')
  if (!container || !bootPanel) return
  container.textContent = ''
  container.appendChild(bootPanel)
  pandaBootFailed()
}

async function boot() {
  if (typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = (await import('resize-observer-polyfill')).default
  }
  const [{ StrictMode, createElement }, { createRoot }, { App }, { installMobileBridge }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../renderer/App'),
    import('../mobile/bridge'),
  ])
  await installMobileBridge()
  root = createRoot(document.getElementById('root')!, {
    onUncaughtError: () => { queueMicrotask(showBootError) },
  })
  root.render(createElement(StrictMode, null, createElement(App)))
}

void boot().catch(showBootError)
