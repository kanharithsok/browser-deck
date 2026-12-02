import { ipcMain, shell, type IpcMainInvokeEvent, type WebContents } from 'electron'
import type { CanvasSize } from '../shared/geometry'
import { PROJECT_LINKS, isProjectLink } from '../shared/links'
import {
  IPC_CHANNELS,
  type CanvasOverlayVisibility,
  type PaneScreenshotResult,
  type PaneSnapshotsResult,
  type ShellState,
  type ScriptResult,
  type WorkspaceIdentity,
  type WorkspaceListResult,
  type WorkspaceTransferResult
} from '../shared/ipc'
import {
  parseCanvasMinimapAction,
  parseCanvasMinimapState,
  type CanvasMinimapAction,
  type CanvasMinimapState
} from '../shared/minimap'
import {
  isTrustedMinimapDocumentUrl,
  isTrustedShellDocumentUrl,
  isTrustedZoomDocumentUrl
} from '../shared/shell'
import {
  CANVAS_MAX_ZOOM,
  CANVAS_MIN_ZOOM,
  parseCanvasZoomAction,
  type CanvasZoomAction
} from '../shared/zoom'
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_NAME,
  defaultWorkspaceLayout,
  isThemePreference,
  type ThemePreference,
  type WorkspaceLayout
} from '../shared/workspace'
import type { BrowserManager } from './browser-manager'

interface IpcContext {
  getBrowserManager: () => BrowserManager | null
  getShellWebContents: () => WebContents | null
  getMinimapWebContents: () => WebContents | null
  getZoomWebContents: () => WebContents | null
  getDevServerUrl: () => string | null
  getCanvasSize: () => CanvasSize
  getWorkspaceLayout: () => WorkspaceLayout
  getWorkspaceIdentity: () => WorkspaceIdentity
  getThemePreference: () => ThemePreference
  getResolvedTheme: () => 'light' | 'dark'
  setThemePreference: (theme: ThemePreference) => void
  updateCanvasMinimapState: (state: CanvasMinimapState) => void
  setCanvasMinimapVisible: (visible: boolean) => void
  setCanvasOverlayVisibility: (visibility: CanvasOverlayVisibility) => void
  setCanvasMinimapCollapsed: (collapsed: boolean) => void
  forwardCanvasMinimapAction: (action: CanvasMinimapAction) => void
  updateCanvasZoomState: () => void
  forwardCanvasZoomAction: (action: CanvasZoomAction) => void
  setCanvasHandMode: (active: boolean) => void
  setCanvasSelectMode: (active: boolean) => void
  saveWorkspaceLayout: (input: unknown) => Promise<ScriptResult>
  clearPaneSiteData: (paneId: string) => Promise<ScriptResult>
  listWorkspaces: () => Promise<WorkspaceListResult>
  exportWorkspace: (workspaceId: string) => Promise<WorkspaceTransferResult>
  importWorkspace: () => Promise<WorkspaceTransferResult>
  createWorkspace: (name: string) => Promise<ScriptResult>
  renameWorkspace: (workspaceId: string, name: string) => Promise<ScriptResult>
  duplicateWorkspace: (workspaceId: string) => Promise<ScriptResult>
  switchWorkspace: (workspaceId: string) => Promise<ScriptResult>
  deleteWorkspace: (workspaceId: string) => Promise<ScriptResult>
}

const unauthorized: ScriptResult = { ok: false, error: 'Unauthorized sender.' }
const unavailable: ScriptResult = { ok: false, error: 'Browser manager is not ready.' }

function isTrustedSender(event: IpcMainInvokeEvent, context: IpcContext): boolean {
  const shell = context.getShellWebContents()
  if (!shell || shell.isDestroyed() || event.sender !== shell) {
    return false
  }
  const frame = event.senderFrame
  if (!frame || frame !== shell.mainFrame) {
    return false
  }
  return isTrustedShellDocumentUrl(frame.url, context.getDevServerUrl())
}

function isTrustedMinimapSender(
  event: IpcMainInvokeEvent,
  context: IpcContext
): boolean {
  const minimap = context.getMinimapWebContents()
  if (!minimap || minimap.isDestroyed() || event.sender !== minimap) {
    return false
  }
  const frame = event.senderFrame
  if (!frame || frame !== minimap.mainFrame) {
    return false
  }
  return isTrustedMinimapDocumentUrl(frame.url, context.getDevServerUrl())
}

function isTrustedZoomSender(
  event: IpcMainInvokeEvent,
  context: IpcContext
): boolean {
  const zoom = context.getZoomWebContents()
  if (!zoom || zoom.isDestroyed() || event.sender !== zoom) {
    return false
  }
  const frame = event.senderFrame
  if (!frame || frame !== zoom.mainFrame) {
    return false
  }
  return isTrustedZoomDocumentUrl(frame.url, context.getDevServerUrl())
}

function emptyShellState(resolvedTheme: 'light' | 'dark'): ShellState {
  return {
    panes: [],
    layout: defaultWorkspaceLayout([]),
    workspace: { id: DEFAULT_WORKSPACE_ID, name: DEFAULT_WORKSPACE_NAME },
    theme: 'system',
    resolvedTheme
  }
}

function readString(value: unknown, maxLength = 2048): string | null {
  if (typeof value !== 'string' || value.length > maxLength) {
    return null
  }
  return value
}

export function registerIpcHandlers(context: IpcContext): void {
  ipcMain.handle(IPC_CHANNELS.getState, (event): ShellState => {
    if (!isTrustedSender(event, context)) {
      return emptyShellState(context.getResolvedTheme())
    }
    const layout = context.getWorkspaceLayout()
    const workspace = context.getWorkspaceIdentity()
    const theme = context.getThemePreference()
    const resolvedTheme = context.getResolvedTheme()
    const manager = context.getBrowserManager()
    return manager
      ? { ...manager.snapshot(), layout, workspace, theme, resolvedTheme }
      : { panes: [], layout, workspace, theme, resolvedTheme }
  })

  ipcMain.handle(IPC_CHANNELS.addPane, async (event, payload: unknown): Promise<ScriptResult> => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }

    const manager = context.getBrowserManager()
    if (!manager) {
      return unavailable
    }

    if (payload !== undefined && typeof payload !== 'string') {
      return { ok: false, error: 'Invalid address.' }
    }

    try {
      return await manager.addPane(payload)
    } catch {
      return { ok: false, error: 'Could not create the browser.' }
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.addPaneWithViewport,
    async (event, payload: unknown, address: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }

      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }

      try {
        return await manager.addPaneWithViewport(
          payload,
          typeof address === 'string' ? address : undefined
        )
      } catch {
        return { ok: false, error: 'Could not create the browser.' }
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.duplicatePane, async (event, payload: unknown): Promise<ScriptResult> => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    const manager = context.getBrowserManager()
    if (!manager) {
      return unavailable
    }
    const paneId = readString(payload, 100)
    if (!paneId) {
      return { ok: false, error: 'Invalid browser ID.' }
    }
    try {
      return await manager.duplicatePane(paneId)
    } catch {
      return { ok: false, error: 'Could not duplicate the browser.' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.closePane, (event, payload: unknown): ScriptResult => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    const manager = context.getBrowserManager()
    if (!manager) {
      return unavailable
    }
    const paneId = readString(payload, 100)
    return paneId ? manager.closePane(paneId) : { ok: false, error: 'Invalid browser ID.' }
  })

  ipcMain.handle(
    IPC_CHANNELS.renamePane,
    (event, paneIdInput: unknown, titleInput: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(paneIdInput, 100)
      const title = readString(titleInput, 400)
      if (!paneId || title === null) {
        return { ok: false, error: 'Invalid browser title.' }
      }
      return manager.renamePane(paneId, title)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.navigate,
    (event, paneIdInput: unknown, addressInput: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(paneIdInput, 100)
      const address = readString(addressInput)
      if (!paneId || address === null) {
        return { ok: false, error: 'Invalid navigation request.' }
      }
      return manager.navigate(paneId, address)
    }
  )

  const registerPaneCommand = (
    channel: string,
    command: (manager: BrowserManager, paneId: string) => ScriptResult
  ): void => {
    ipcMain.handle(channel, (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(payload, 100)
      return paneId ? command(manager, paneId) : { ok: false, error: 'Invalid browser ID.' }
    })
  }

  registerPaneCommand(IPC_CHANNELS.back, (manager, paneId) => manager.back(paneId))
  registerPaneCommand(IPC_CHANNELS.forward, (manager, paneId) => manager.forward(paneId))
  registerPaneCommand(IPC_CHANNELS.reload, (manager, paneId) => manager.reload(paneId))

  ipcMain.handle(IPC_CHANNELS.reloadAll, (event): ScriptResult => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    return context.getBrowserManager()?.reloadAll() ?? unavailable
  })

  ipcMain.handle(IPC_CHANNELS.setPaneBounds, (event, payload: unknown): ScriptResult => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    const manager = context.getBrowserManager()
    if (!manager) {
      return unavailable
    }
    return manager.setBounds(payload, context.getCanvasSize())
  })

  ipcMain.handle(
    IPC_CHANNELS.setPaneViewport,
    (event, paneIdInput: unknown, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(paneIdInput, 100)
      if (!paneId) {
        return { ok: false, error: 'Invalid browser ID.' }
      }
      return manager.setViewport(paneId, payload)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.rotatePaneViewport,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(payload, 100)
      return paneId ? manager.rotateViewport(paneId) : { ok: false, error: 'Invalid browser ID.' }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.capturePaneScreenshot,
    async (event, payload: unknown): Promise<PaneScreenshotResult> => {
      if (!isTrustedSender(event, context)) {
        return { ok: false, error: 'Unauthorized sender.' }
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return { ok: false, error: 'Browser manager is not ready.' }
      }
      const paneId = readString(payload, 100)
      if (!paneId) {
        return { ok: false, error: 'Invalid browser ID.' }
      }
      try {
        return await manager.captureScreenshot(paneId)
      } catch {
        return { ok: false, error: 'Could not capture the browser screenshot.' }
      }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.copyPaneUrl,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(payload, 100)
      return paneId
        ? manager.copyUrl(paneId)
        : { ok: false, error: 'Invalid browser ID.' }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.clearPaneSiteData,
    async (event, payload: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const paneId = readString(payload, 100)
      if (!paneId) {
        return { ok: false, error: 'Invalid browser ID.' }
      }
      try {
        return await context.clearPaneSiteData(paneId)
      } catch {
        return { ok: false, error: 'Could not clear the browser data.' }
      }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.openPaneExternal,
    async (event, payload: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(payload, 100)
      if (!paneId) {
        return { ok: false, error: 'Invalid browser ID.' }
      }
      try {
        return await manager.openExternal(paneId)
      } catch {
        return { ok: false, error: 'Could not open the browser.' }
      }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.openProjectLink,
    async (event, payload: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      if (!isProjectLink(payload)) {
        return { ok: false, error: 'Invalid project link.' }
      }
      try {
        await shell.openExternal(PROJECT_LINKS[payload])
        return { ok: true }
      } catch {
        return { ok: false, error: 'Could not open the link.' }
      }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.openPaneDevTools,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return unavailable
      }
      const paneId = readString(payload, 100)
      return paneId
        ? manager.openDevTools(paneId)
        : { ok: false, error: 'Invalid browser ID.' }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.saveWorkspaceLayout,
    async (event, payload: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      try {
        return await context.saveWorkspaceLayout(payload)
      } catch {
        return { ok: false, error: 'Could not save the workspace layout.' }
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.listWorkspaces, async (event): Promise<WorkspaceListResult> => {
    if (!isTrustedSender(event, context)) {
      return { ok: false, error: 'Unauthorized sender.' }
    }
    return context.listWorkspaces()
  })

  ipcMain.handle(
    IPC_CHANNELS.exportWorkspace,
    async (event, payload: unknown): Promise<WorkspaceTransferResult> => {
      if (!isTrustedSender(event, context)) {
        return { ok: false, error: 'Unauthorized sender.' }
      }
      const workspaceId = readString(payload, 100)
      if (!workspaceId) {
        return { ok: false, error: 'Invalid workspace ID.' }
      }
      try {
        return await context.exportWorkspace(workspaceId)
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Could not export the workspace.'
        }
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.importWorkspace, async (event): Promise<WorkspaceTransferResult> => {
    if (!isTrustedSender(event, context)) {
      return { ok: false, error: 'Unauthorized sender.' }
    }
    try {
      return await context.importWorkspace()
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Could not import the workspace.'
      }
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.createWorkspace,
    async (event, nameInput: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const name = readString(nameInput, 200)
      return name === null
        ? { ok: false, error: 'Invalid workspace name.' }
        : context.createWorkspace(name)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.renameWorkspace,
    async (event, workspaceIdInput: unknown, nameInput: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const workspaceId = readString(workspaceIdInput, 100)
      const name = readString(nameInput, 200)
      if (!workspaceId || name === null) {
        return { ok: false, error: 'Invalid workspace name.' }
      }
      return context.renameWorkspace(workspaceId, name)
    }
  )

  const registerWorkspaceAction = (
    channel: string,
    action: (workspaceId: string) => Promise<ScriptResult>
  ): void => {
    ipcMain.handle(channel, async (event, payload: unknown): Promise<ScriptResult> => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const workspaceId = readString(payload, 100)
      if (!workspaceId) {
        return { ok: false, error: 'Invalid workspace ID.' }
      }
      return action(workspaceId)
    })
  }

  registerWorkspaceAction(IPC_CHANNELS.duplicateWorkspace, context.duplicateWorkspace)
  registerWorkspaceAction(IPC_CHANNELS.switchWorkspace, context.switchWorkspace)
  registerWorkspaceAction(IPC_CHANNELS.deleteWorkspace, context.deleteWorkspace)

  ipcMain.handle(IPC_CHANNELS.bringPaneToFront, (event, payload: unknown): ScriptResult => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    const manager = context.getBrowserManager()
    if (!manager) {
      return unavailable
    }
    const paneId = readString(payload, 100)
    return paneId ? manager.bringPaneToFront(paneId) : { ok: false, error: 'Invalid browser ID.' }
  })

  ipcMain.handle(IPC_CHANNELS.sendPaneToBack, (event, payload: unknown): ScriptResult => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    const manager = context.getBrowserManager()
    if (!manager) {
      return unavailable
    }
    const paneId = readString(payload, 100)
    return paneId ? manager.sendPaneToBack(paneId) : { ok: false, error: 'Invalid browser ID.' }
  })

  ipcMain.handle(IPC_CHANNELS.setTheme, (event, payload: unknown): ScriptResult => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    if (!isThemePreference(payload)) {
      return { ok: false, error: 'Invalid theme preference.' }
    }
    context.setThemePreference(payload)
    return { ok: true }
  })

  ipcMain.handle(
    IPC_CHANNELS.capturePaneSnapshots,
    async (event): Promise<PaneSnapshotsResult> => {
      if (!isTrustedSender(event, context)) {
        return { ok: false, error: 'Unauthorized sender.' }
      }
      const manager = context.getBrowserManager()
      if (!manager) {
        return { ok: false, error: 'Browser manager is not ready.' }
      }
      try {
        return { ok: true, snapshots: await manager.captureSnapshots() }
      } catch {
        return { ok: false, error: 'Could not capture browser snapshots.' }
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.setCanvasZoom, (event, payload: unknown): ScriptResult => {
    if (!isTrustedSender(event, context)) {
      return unauthorized
    }
    const manager = context.getBrowserManager()
    if (!manager) {
      return unavailable
    }
    if (
      typeof payload !== 'number' ||
      !Number.isFinite(payload) ||
      payload < CANVAS_MIN_ZOOM ||
      payload > CANVAS_MAX_ZOOM
    ) {
      return { ok: false, error: 'Invalid canvas zoom.' }
    }
    manager.setCanvasZoom(payload)
    context.updateCanvasZoomState()
    return { ok: true }
  })

  ipcMain.handle(
    IPC_CHANNELS.setCanvasHandMode,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      if (typeof payload !== 'boolean') {
        return { ok: false, error: 'Invalid canvas hand mode.' }
      }
      context.setCanvasHandMode(payload)
      return { ok: true }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.setCanvasSelectMode,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      if (typeof payload !== 'boolean') {
        return { ok: false, error: 'Invalid canvas select mode.' }
      }
      context.setCanvasSelectMode(payload)
      return { ok: true }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.canvasZoomAction,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedZoomSender(event, context)) {
        return unauthorized
      }
      const action = parseCanvasZoomAction(payload)
      if (!action) {
        return { ok: false, error: 'Invalid canvas zoom action.' }
      }
      context.forwardCanvasZoomAction(action)
      return { ok: true }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.updateCanvasMinimap,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      const state = parseCanvasMinimapState(payload)
      if (!state) {
        return { ok: false, error: 'Invalid canvas minimap state.' }
      }
      context.updateCanvasMinimapState(state)
      return { ok: true }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.setCanvasMinimapVisible,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      if (typeof payload !== 'boolean') {
        return { ok: false, error: 'Invalid canvas minimap visibility.' }
      }
      context.setCanvasMinimapVisible(payload)
      return { ok: true }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.setCanvasOverlayVisibility,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedSender(event, context)) {
        return unauthorized
      }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return { ok: false, error: 'Invalid canvas overlay visibility.' }
      }
      const record = payload as Record<string, unknown>
      if (typeof record.minimap !== 'boolean' || typeof record.zoom !== 'boolean') {
        return { ok: false, error: 'Invalid canvas overlay visibility.' }
      }
      context.setCanvasOverlayVisibility({
        minimap: record.minimap,
        zoom: record.zoom
      })
      return { ok: true }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.canvasMinimapAction,
    (event, payload: unknown): ScriptResult => {
      if (!isTrustedMinimapSender(event, context)) {
        return unauthorized
      }
      const action = parseCanvasMinimapAction(payload)
      if (!action) {
        return { ok: false, error: 'Invalid canvas minimap action.' }
      }
      if (action.type === 'collapse') {
        // Resize immediately for responsiveness; the shell records the user's
        // explicit choice so automatic collapsing stops overriding it.
        context.setCanvasMinimapCollapsed(action.collapsed)
      }
      context.forwardCanvasMinimapAction(action)
      return { ok: true }
    }
  )

}
