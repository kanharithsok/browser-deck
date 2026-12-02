import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  app,
  clipboard,
  dialog,
  shell,
  WebContentsView,
  type BaseWindow,
  type WebContents
} from 'electron'
import {
  CANVAS_RESPONSIVE_HEIGHT,
  CANVAS_RESPONSIVE_WIDTH
} from '../shared/canvas'
import { parsePaneBounds, type CanvasSize } from '../shared/geometry'
import type {
  PaneNotice,
  PaneScreenshotResult,
  PaneState,
  PaneViewRect,
  ScriptResult,
  ShellSnapshot
} from '../shared/ipc'
import { partitionForProfile, type BrowserProfile } from '../shared/profiles'
import { screenshotFileName } from '../shared/screenshot'
import { MAX_URL_LENGTH, isAllowedNavigationUrl, normalizeAddress } from '../shared/url'
import { userAgentForViewport } from '../shared/user-agent'
import {
  RESPONSIVE_VIEWPORT,
  parsePaneViewport,
  toggleViewportRotation,
  usesMobileViewportBehavior,
  viewportContentSize,
  viewportDisplayScale,
  type PaneViewport
} from '../shared/viewports'
import {
  isValidPaneId,
  parsePaneTitle,
  type WorkspacePaneDefinition
} from '../shared/workspace'
import type { ProfileStore } from './profile-store'
import { getProfileSession } from './session-policy'

export type PaneColorScheme = 'light' | 'dark'

interface PaneRecord {
  id: string
  profile: BrowserProfile
  view: WebContentsView
  title: string
  customTitle: string | null
  url: string
  pendingUrl: string | null
  isLoading: boolean
  error: string | null
  hasBounds: boolean
  shellVisible: boolean
  viewport: PaneViewport
  defaultUserAgent: string
  appliedUserAgent: string
  lastEmulationSignature: string
  emulationEnabled: boolean
  appliedScale: number
  touchEmulationEnabled: boolean | null
  pageReady: boolean
  lastColorScheme: PaneColorScheme | null
  colorSchemeErrorLogged: boolean
  /** Latest in-flight emulation CDP command, awaited by a staged reveal. */
  emulationPending: Promise<void> | null
  /** Latest on-screen rect requested by the shell for this pane. */
  targetRect: PaneViewRect | null
  /**
   * Parked views keep their real bounds and stay visible to Chromium (so the
   * page has its true viewport and keeps rendering) but sit beneath the
   * opaque shell view until a correctly scaled frame exists.
   */
  parked: boolean
  /** Where a parked view returns in the native stack. */
  parkedRestore: WebContentsView | 'top' | 'bottom' | null
  revealGeneration: number
  destroyed: boolean
}

/** Upper bound on waiting for a parked view's fresh frame. */
const PARKED_REVEAL_TIMEOUT_MS = 150
/** Isolated world for the constant frame-wait script; never the page's world. */
const FRAME_WAIT_WORLD_ID = 1_337

interface BrowserManagerOptions {
  onStateChanged: (state: ShellSnapshot) => void
  onPaneFocused?: (paneId: string) => void
  onPaneNotice?: (notice: PaneNotice) => void
  onPaneSelfClosed?: (paneTitle: string) => void
  onPaneRenameRequested?: (paneId: string) => void
  onPaneRemoved?: (paneId: string, profileId: string) => void
  onPaneLayerChanged?: () => void
  getColorScheme: () => PaneColorScheme
}

export interface PaneInitialization {
  id?: string
  profile: BrowserProfile
  url: string
  viewport?: PaneViewport
  customTitle?: string | null
}

function fallbackTitle(url: string): string {
  if (url === 'about:blank' || !url) {
    return 'New browser'
  }
  try {
    return new URL(url).hostname || 'New browser'
  } catch {
    return 'New browser'
  }
}

function isAbortError(errorCode: number): boolean {
  // ERR_ABORTED is emitted when a navigation is superseded by another one.
  return errorCode === -3
}

/**
 * Owns the native browser panes and their WebContents. The trusted shell only
 * receives narrow, validated operations; remote pages never receive this API.
 */
export class BrowserManager {
  private readonly panes = new Map<string, PaneRecord>()
  private destroyed = false
  private canvasZoom = 1

  constructor(
    private readonly window: BaseWindow,
    private readonly profileStore: ProfileStore,
    private readonly options: BrowserManagerOptions
  ) {}

  async initialize(panes: PaneInitialization[]): Promise<void> {
    for (const pane of panes) {
      if (pane.id !== undefined && !isValidPaneId(pane.id)) {
        throw new Error('Invalid browser ID in workspace.')
      }
      const normalized = normalizeAddress(pane.url)
      this.createPane(pane.profile, normalized.ok ? normalized.url : 'about:blank', {
        id: pane.id,
        viewport: pane.viewport,
        customTitle: pane.customTitle
      })
    }
  }

  async addPane(address?: string): Promise<ScriptResult> {
    const profile = await this.profileStore.create()
    return this.addPaneForProfile(profile, address)
  }

  async addPaneWithViewport(input: unknown, address?: string): Promise<ScriptResult> {
    const parsed = parsePaneViewport(input)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }
    const profile = await this.profileStore.create()
    return this.addPaneForProfile(profile, address, parsed.viewport)
  }

  async duplicatePane(paneId: string): Promise<ScriptResult> {
    const source = this.requirePane(paneId)
    if (!source) {
      return { ok: false, error: 'Browser not found.' }
    }
    const profile = await this.profileStore.create()
    if (this.destroyed || this.window.isDestroyed()) {
      return { ok: false, error: 'BrowserDeck window is not available.' }
    }
    this.createPane(profile, source.url, {
      viewport: { ...source.viewport },
      customTitle: source.customTitle
    })
    return { ok: true }
  }

  renamePane(paneId: string, title: unknown): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }

    const parsed = parsePaneTitle(title)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }

    // Pressing Enter on the prefilled page title should not pin it as a custom
    // name; only an actual edit changes the pane title state.
    if (record.customTitle === null && parsed.title === record.title) {
      return { ok: true }
    }

    if (record.customTitle !== parsed.title) {
      record.customTitle = parsed.title
      this.emitState()
    }
    return { ok: true }
  }

  private addPaneForProfile(
    profile: BrowserProfile,
    address?: string,
    viewport?: PaneViewport
  ): ScriptResult {
    let url = 'about:blank'
    if (address !== undefined && address.trim() !== '') {
      if (address.length > MAX_URL_LENGTH) {
        return { ok: false, error: 'Address is too long.' }
      }
      const normalized = normalizeAddress(address)
      if (!normalized.ok) {
        return { ok: false, error: normalized.error }
      }
      url = normalized.url
    }

    if (this.destroyed || this.window.isDestroyed()) {
      return { ok: false, error: 'BrowserDeck window is not available.' }
    }

    this.createPane(profile, url, viewport === undefined ? {} : { viewport })
    return { ok: true }
  }

  closePane(paneId: string): ScriptResult {
    const record = this.panes.get(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }
    this.destroyPane(record)
    return { ok: true }
  }

  navigate(paneId: string, address: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }

    if (address.length > MAX_URL_LENGTH) {
      return { ok: false, error: 'Address is too long.' }
    }

    const normalized = normalizeAddress(address)
    if (!normalized.ok) {
      return { ok: false, error: normalized.error }
    }

    this.load(record, normalized.url)
    return { ok: true }
  }

  back(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }

    const history = record.view.webContents.navigationHistory
    if (!history.canGoBack()) {
      return { ok: false, error: 'No previous page.' }
    }
    history.goBack()
    return { ok: true }
  }

  forward(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }

    const history = record.view.webContents.navigationHistory
    if (!history.canGoForward()) {
      return { ok: false, error: 'No next page.' }
    }
    history.goForward()
    return { ok: true }
  }

  reload(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }

    if (record.pendingUrl) {
      this.load(record, record.pendingUrl)
      return { ok: true }
    }

    this.prepareForNavigation(record)
    record.view.webContents.reload()
    this.emitState()
    return { ok: true }
  }

  reloadAll(): ScriptResult {
    for (const record of this.panes.values()) {
      if (record.destroyed || record.view.webContents.isDestroyed()) {
        continue
      }

      if (record.pendingUrl) {
        this.load(record, record.pendingUrl)
      } else {
        this.prepareForNavigation(record)
        record.view.webContents.reload()
      }
    }
    this.emitState()
    return { ok: true }
  }

  bringPaneToFront(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }
    if (this.window.isDestroyed()) {
      return { ok: false, error: 'Window is not available.' }
    }

    if (record.parked) {
      record.parkedRestore = 'top'
      return { ok: true }
    }
    // Re-adding an existing child moves it to the top of the native stack.
    this.window.contentView.addChildView(record.view)
    this.options.onPaneLayerChanged?.()
    return { ok: true }
  }

  sendPaneToBack(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }
    if (this.window.isDestroyed()) {
      return { ok: false, error: 'Window is not available.' }
    }

    if (record.parked) {
      record.parkedRestore = 'bottom'
      return { ok: true }
    }
    // Pane views start directly above the trusted shell.
    const others = this.window.contentView.children.filter((child) => child !== record.view)
    this.window.contentView.addChildView(record.view, this.aboveShellIndex(others))
    return { ok: true }
  }

  /** Test inspection: panes rendering beneath the shell before a reveal. */
  parkedPaneIds(): string[] {
    return [...this.panes.values()]
      .filter((record) => !record.destroyed && record.parked)
      .map((record) => record.id)
  }

  viewOrder(): string[] {
    if (this.window.isDestroyed()) {
      return []
    }

    const order: string[] = []
    for (const child of this.window.contentView.children) {
      for (const record of this.panes.values()) {
        if (!record.destroyed && record.view === child) {
          order.push(record.id)
          break
        }
      }
    }
    return order
  }

  setBounds(input: unknown, canvas: CanvasSize): ScriptResult {
    const parsed = parsePaneBounds(input, new Set(this.panes.keys()), canvas)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }

    for (const update of parsed.updates) {
      const record = this.panes.get(update.paneId)
      if (!record || record.destroyed || record.view.webContents.isDestroyed()) {
        continue
      }
      record.shellVisible = update.visible
      const firstBounds = !record.hasBounds
      const wasLive = record.view.getVisible() && !record.parked
      if (update.visible || firstBounds) {
        record.targetRect = update.rect
      }
      record.hasBounds = true

      if (
        !record.parked &&
        ((update.visible && !wasLive && this.wantsVisible(record)) ||
          (!record.pageReady && this.needsEmulation(record)))
      ) {
        // A hidden view has no frame for its new size or scale, and a page
        // that is not ready cannot be emulated yet. Showing either in place
        // would flash a stale or unscaled frame, so render it parked beneath the
        // shell first.
        this.park(record)
      }
      this.placeView(record)
      this.applyEmulation(record)
      if (record.parked) {
        this.scheduleUnpark(record)
      }

      if (firstBounds && record.pendingUrl) {
        this.load(record, record.pendingUrl)
      }
    }

    return { ok: true }
  }

  setColorScheme(scheme: PaneColorScheme): void {
    for (const record of this.panes.values()) {
      record.lastColorScheme = null
      this.applyColorScheme(record, scheme)
    }
  }

  canvasZoomValue(): number {
    return this.canvasZoom
  }

  setCanvasZoom(zoom: number): void {
    if (this.canvasZoom === zoom) {
      return
    }
    this.canvasZoom = zoom
    for (const record of this.panes.values()) {
      record.lastEmulationSignature = ''
      this.applyEmulation(record)
    }
  }

  setViewport(paneId: string, input: unknown): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }

    const parsed = parsePaneViewport(input)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }

    record.viewport = parsed.viewport
    const userAgentChanged = this.applyUserAgent(record)
    record.lastEmulationSignature = ''
    this.applyEmulation(record)
    if (userAgentChanged && record.url !== 'about:blank') {
      this.load(record, record.url)
    } else {
      this.emitState()
    }
    return { ok: true }
  }

  rotateViewport(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }

    const next = toggleViewportRotation(record.viewport)
    if (!next) {
      return { ok: false, error: 'Responsive browsers do not have a fixed orientation.' }
    }

    record.viewport = next
    record.lastEmulationSignature = ''
    this.applyEmulation(record)
    this.emitState()
    return { ok: true }
  }

  async captureScreenshot(paneId: string): Promise<PaneScreenshotResult> {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }
    if (record.url === 'about:blank') {
      return { ok: false, error: 'There is no page to capture yet.' }
    }

    try {
      const image = await record.view.webContents.capturePage()
      if (image.isEmpty()) {
        return { ok: false, error: 'The page did not produce a screenshot.' }
      }

      const defaultPath = path.join(
        app.getPath('pictures'),
        screenshotFileName(record.url, new Date())
      )
      const result = await dialog.showSaveDialog(this.window, {
        title: 'Save browser screenshot',
        buttonLabel: 'Save',
        defaultPath,
        filters: [{ name: 'PNG image', extensions: ['png'] }]
      })
      if (result.canceled || !result.filePath) {
        return { ok: true, canceled: true }
      }

      const filePath = result.filePath.toLowerCase().endsWith('.png')
        ? result.filePath
        : `${result.filePath}.png`
      await writeFile(filePath, image.toPNG())
      return { ok: true, filePath }
    } catch {
      return { ok: false, error: 'Could not save the screenshot.' }
    }
  }

  snapshot(): ShellSnapshot {
    const panes: PaneState[] = []
    for (const record of this.panes.values()) {
      const webContents = this.liveWebContents(record)
      if (!webContents) {
        continue
      }

      const canGoBack = webContents.navigationHistory.canGoBack()
      const canGoForward = webContents.navigationHistory.canGoForward()

      panes.push({
        id: record.id,
        profileId: record.profile.id,
        title: record.customTitle ?? (record.title || fallbackTitle(record.url)),
        customTitle: record.customTitle,
        url: record.url,
        isLoading: record.isLoading,
        canGoBack,
        canGoForward,
        error: record.error,
        viewport: { ...record.viewport }
      })
    }

    return { panes }
  }

  profileIdForPane(paneId: string): string | null {
    const record = this.panes.get(paneId)
    return record && !record.destroyed ? record.profile.id : null
  }

  profilePaneIds(): Map<string, string[]> {
    const usage = new Map<string, string[]>()
    for (const record of this.panes.values()) {
      if (!this.liveWebContents(record)) {
        continue
      }
      const paneIds = usage.get(record.profile.id) ?? []
      paneIds.push(record.id)
      usage.set(record.profile.id, paneIds)
    }
    return usage
  }

  notifyProfilesChanged(): void {
    this.emitState()
  }

  workspacePanes(): WorkspacePaneDefinition[] {
    const panes: WorkspacePaneDefinition[] = []
    for (const record of this.panes.values()) {
      if (!this.liveWebContents(record)) {
        continue
      }
      panes.push({
        id: record.id,
        profileId: record.profile.id,
        url: record.url,
        viewport: { ...record.viewport },
        ...(record.customTitle ? { title: record.customTitle } : {})
      })
    }
    return panes
  }

  viewBounds(): Array<{ paneId: string; rect: PaneViewRect }> {
    const bounds: Array<{ paneId: string; rect: PaneViewRect }> = []
    for (const record of this.panes.values()) {
      if (this.liveWebContents(record)) {
        bounds.push({ paneId: record.id, rect: record.view.getBounds() })
      }
    }
    return bounds
  }

  viewStates(): Array<{ paneId: string; rect: PaneViewRect; visible: boolean }> {
    const states: Array<{ paneId: string; rect: PaneViewRect; visible: boolean }> = []
    for (const record of this.panes.values()) {
      if (this.liveWebContents(record)) {
        states.push({
          paneId: record.id,
          rect: record.view.getBounds(),
          visible: record.view.getVisible()
        })
      }
    }
    return states
  }

  emulationState(paneId: string): {
    enabled: boolean
    scale: number
    viewport: PaneViewport
  } | null {
    const record = this.panes.get(paneId)
    if (!record || !this.liveWebContents(record)) {
      return null
    }
    return {
      enabled: record.emulationEnabled,
      scale: record.appliedScale,
      viewport: { ...record.viewport }
    }
  }

  async captureSnapshots(): Promise<Record<string, string>> {
    const snapshots: Record<string, string> = {}
    await Promise.all(
      [...this.panes.values()].map(async (record) => {
        const webContents = this.liveWebContents(record)
        // A hidden view has no fresh frame; capturing it yields only the page
        // background. Skip it so the shell keeps its last good snapshot.
        if (!webContents || record.url === 'about:blank' || !record.view.getVisible()) {
          return
        }
        try {
          const image = await webContents.capturePage()
          if (image.isEmpty()) {
            return
          }
          const jpeg = image.toJPEG(82)
          snapshots[record.id] = `data:image/jpeg;base64,${jpeg.toString('base64')}`
        } catch {
          // A snapshot is a progressive enhancement for canvas panning.
        }
      })
    )
    return snapshots
  }

  async readCookie(paneId: string): Promise<string | null> {
    const record = this.panes.get(paneId)
    const webContents = record ? this.liveWebContents(record) : null
    if (!webContents) {
      return null
    }

    const value: unknown = await webContents.executeJavaScript('document.cookie')
    return typeof value === 'string' ? value : null
  }

  getWebContentsId(paneId: string): number | null {
    const record = this.panes.get(paneId)
    const webContents = record ? this.liveWebContents(record) : null
    return webContents ? webContents.id : null
  }

  copyUrl(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }
    if (record.url === 'about:blank') {
      return { ok: false, error: 'There is no page URL to copy yet.' }
    }
    clipboard.writeText(record.url)
    return { ok: true }
  }

  async openExternal(paneId: string): Promise<ScriptResult> {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }
    if (record.url === 'about:blank' || !isAllowedNavigationUrl(record.url)) {
      return { ok: false, error: 'This browser has no web address to open.' }
    }
    await shell.openExternal(record.url)
    return { ok: true }
  }

  openDevTools(paneId: string): ScriptResult {
    const record = this.requirePane(paneId)
    if (!record) {
      return { ok: false, error: 'Browser not found.' }
    }
    record.view.webContents.openDevTools({ mode: 'detach' })
    return { ok: true }
  }

  paneIdForWebContentsId(webContentsId: number): string | null {
    for (const record of this.panes.values()) {
      const webContents = this.liveWebContents(record)
      if (webContents?.id === webContentsId) {
        return record.id
      }
    }
    return null
  }

  /** Matches a blocked download to the pane whose profile and origin initiated it. */
  paneIdForDownload(profileId: string, origin: string): string | null {
    let fallback: string | null = null
    for (const record of this.panes.values()) {
      if (record.profile.id !== profileId || !this.liveWebContents(record)) {
        continue
      }
      fallback ??= record.id
      if (!origin) {
        continue
      }
      try {
        if (new URL(record.url).origin === origin) {
          return record.id
        }
      } catch {
        // about:blank and invalid URLs cannot match an origin.
      }
    }
    return fallback
  }

  destroyAll(): void {
    if (this.destroyed) {
      return
    }
    this.destroyed = true

    for (const record of [...this.panes.values()]) {
      this.destroyPane(record, false, false)
    }
  }

  private createPane(
    profile: BrowserProfile,
    initialUrl: string,
    options: { id?: string; viewport?: PaneViewport; customTitle?: string | null } = {}
  ): PaneRecord {
    if (this.destroyed || this.window.isDestroyed()) {
      throw new Error('BrowserDeck window is not available.')
    }

    const paneId = options.id ?? randomUUID()
    if (!isValidPaneId(paneId) || this.panes.has(paneId)) {
      throw new Error('Pane ID is invalid or duplicated.')
    }

    let customTitle: string | null = null
    if (options.customTitle !== undefined && options.customTitle !== null) {
      const parsedTitle = parsePaneTitle(options.customTitle)
      if (!parsedTitle.ok) {
        throw new Error(parsedTitle.error)
      }
      customTitle = parsedTitle.title
    }

    const parsedViewport =
      options.viewport === undefined
        ? { ok: true as const, viewport: { ...RESPONSIVE_VIEWPORT } }
        : parsePaneViewport(options.viewport)
    if (!parsedViewport.ok) {
      throw new Error(parsedViewport.error)
    }

    const view = new WebContentsView({
      webPreferences: {
        partition: partitionForProfile(profile.id),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        navigateOnDragDrop: false,
        devTools: true
      }
    })

    const record: PaneRecord = {
      id: paneId,
      profile,
      view,
      title: fallbackTitle(initialUrl),
      customTitle,
      url: initialUrl,
      pendingUrl: null,
      isLoading: true,
      error: null,
      hasBounds: false,
      shellVisible: true,
      viewport: parsedViewport.viewport,
      defaultUserAgent: view.webContents.getUserAgent(),
      appliedUserAgent: '',
      lastEmulationSignature: '',
      emulationEnabled: false,
      appliedScale: 0,
      touchEmulationEnabled: null,
      pageReady: false,
      emulationPending: null,
      targetRect: null,
      parked: false,
      parkedRestore: null,
      revealGeneration: 0,
      lastColorScheme: null,
      colorSchemeErrorLogged: false,
      destroyed: false
    }

    try {
      this.window.contentView.addChildView(view)
      this.options.onPaneLayerChanged?.()
    } catch (error) {
      if (!view.webContents.isDestroyed()) {
        view.webContents.close()
      }
      throw error
    }

    this.panes.set(record.id, record)
    view.setBackgroundColor(this.options.getColorScheme() === 'dark' ? '#101010' : '#ffffff')
    view.setBorderRadius(8)
    view.setVisible(false)
    this.applyColorScheme(record, this.options.getColorScheme())

    // Touch the session before loading so the remote policy applies to the
    // very first request, not just later navigations.
    getProfileSession(profile.id)

    this.applyUserAgent(record)
    this.attachEvents(record)
    this.load(record, initialUrl)
    return record
  }

  private attachEvents(record: PaneRecord): void {
    const webContents = record.view.webContents

    webContents.on('did-start-loading', () => {
      record.isLoading = true
      record.error = null
      record.pageReady = false
      // A navigation can reset Chromium's emulation. Force the next stop to
      // reapply the current viewport and Canvas scale even if the signature is
      // unchanged from before the reload.
      record.lastEmulationSignature = ''
      record.touchEmulationEnabled = null
      this.emitState()
    })

    webContents.on('did-start-navigation', (details) => {
      // A new main-frame document can reset Chromium emulation, so until
      // load-stop re-applies it the page would render unscaled in place (an
      // unfitted layout that then visibly re-zooms). Keep it rendering
      // parked beneath the shell instead; hiding it, or moving it outside the
      // window, would give the page a 0x0 viewport.
      // Same-document (history API) navigations keep their emulation.
      if (
        details.isMainFrame &&
        !details.isSameDocument &&
        this.needsEmulation(record) &&
        !record.parked
      ) {
        this.park(record)
      }
    })

    webContents.on('did-stop-loading', () => {
      record.isLoading = false
      record.pageReady = true
      this.applyEmulation(record)
      this.applyColorScheme(record)
      this.syncVisibility(record)
      if (record.parked) {
        this.scheduleUnpark(record)
      }
      this.emitState()
    })

    webContents.on('did-navigate', (_event, url) => {
      record.url = url
      record.error = null
      record.lastColorScheme = null
      this.applyColorScheme(record)
      this.syncVisibility(record)
      this.emitState()
    })

    webContents.on('did-navigate-in-page', (_event, url) => {
      record.url = url
      this.emitState()
    })

    webContents.on('dom-ready', () => {
      this.applyColorScheme(record)
    })

    webContents.on('page-title-updated', (event, title) => {
      event.preventDefault()
      record.title = title
      this.emitState()
    })

    webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame || isAbortError(errorCode)) {
        return
      }
      record.isLoading = false
      record.error = `${errorDescription} (${errorCode})`
      record.url = validatedUrl || record.url
      record.view.setVisible(false)
      this.emitState()
    })

    webContents.on('render-process-gone', () => {
      record.isLoading = false
      record.error = 'The page process ended unexpectedly.'
      record.view.setVisible(false)
      this.emitState()
    })

    webContents.on('will-navigate', (event) => {
      if (!isAllowedNavigationUrl(event.url)) {
        event.preventDefault()
      }
    })

    webContents.on('will-redirect', (event) => {
      if (!isAllowedNavigationUrl(event.url)) {
        event.preventDefault()
      }
    })

    webContents.setWindowOpenHandler(() => {
      this.reportNotice(record, 'Popup blocked')
      return { action: 'deny' }
    })
    webContents.on('will-attach-webview', (event) => {
      event.preventDefault()
    })

    webContents.on('destroyed', () => {
      this.handleUnexpectedDestruction(record)
    })

    webContents.on('focus', () => {
      if (!record.destroyed) {
        this.options.onPaneFocused?.(record.id)
      }
    })
  }

  private reportNotice(record: PaneRecord, message: string): void {
    this.options.onPaneNotice?.({ paneId: record.id, message })
  }

  private handleUnexpectedDestruction(record: PaneRecord): void {
    if (record.destroyed || !this.panes.has(record.id)) {
      return
    }

    record.destroyed = true
    this.panes.delete(record.id)

    if (!this.window.isDestroyed()) {
      this.window.contentView.removeChildView(record.view)
    }

    const paneTitle = (record.customTitle ?? record.title).trim().slice(0, 120) || 'Untitled browser'
    this.options.onPaneSelfClosed?.(paneTitle)
    this.options.onPaneRemoved?.(record.id, record.profile.id)
    this.emitState()
  }

  private applyColorScheme(record: PaneRecord, scheme = this.options.getColorScheme()): void {
    const webContents = this.liveWebContents(record)
    if (!webContents || record.lastColorScheme === scheme) {
      return
    }

    record.lastColorScheme = scheme
    record.view.setBackgroundColor(scheme === 'dark' ? '#101010' : '#ffffff')

    const apply = async (): Promise<void> => {
      try {
        if (!webContents.debugger.isAttached()) {
          webContents.debugger.attach('1.3')
          webContents.debugger.once('detach', () => {
            record.lastColorScheme = null
          })
        }
        await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
          media: '',
          features: [{ name: 'prefers-color-scheme', value: scheme }]
        })
      } catch (error) {
        record.lastColorScheme = null
        if (!record.colorSchemeErrorLogged) {
          record.colorSchemeErrorLogged = true
          console.warn(
            `Could not apply the ${scheme} color scheme to pane ${record.id}.`,
            error
          )
        }
      }
    }

    void apply()
  }

  private prepareForNavigation(record: PaneRecord): void {
    record.error = null
    record.isLoading = true
    this.syncVisibility(record)
  }

  private syncVisibility(record: PaneRecord): void {
    this.placeView(record)
  }

  /** Visibility conditions other than the shell's own visible flag. */
  private wantsVisible(record: PaneRecord): boolean {
    return record.hasBounds && record.error === null && record.url !== 'about:blank'
  }

  /** True when the pane renders through Chromium emulation, not 1:1. */
  private needsEmulation(record: PaneRecord): boolean {
    return record.viewport.preset !== 'responsive' || this.canvasZoom !== 1
  }

  private placeView(record: PaneRecord): void {
    if (record.targetRect) {
      record.view.setBounds(record.targetRect)
    }
    record.view.setVisible(record.shellVisible && this.wantsVisible(record))
  }

  private park(record: PaneRecord): void {
    if (!record.parked && !this.window.isDestroyed()) {
      const children = this.window.contentView.children
      const index = children.indexOf(record.view)
      record.parkedRestore = index > 0 ? (children[index - 1] as WebContentsView) : 'bottom'
      // Index 0 is the opaque trusted shell; beneath it the view is covered.
      this.window.contentView.addChildView(record.view, 0)
    }
    record.parked = true
    record.revealGeneration += 1
    // Emulation sent while the view was hidden has not been rendered; resend
    // it once the view is live beneath the shell.
    record.lastEmulationSignature = ''
  }

  /**
   * Moves a parked view on screen once the page has painted with the current
   * size and emulation. A page still loading with emulation stays parked;
   * the load-stop handler schedules the reveal after applying emulation.
   */
  private scheduleUnpark(record: PaneRecord): void {
    const generation = ++record.revealGeneration
    void (async () => {
      if (!record.pageReady && this.needsEmulation(record)) {
        return
      }
      const webContents = this.liveWebContents(record)
      if (webContents) {
        await this.waitForFreshFrame(record, webContents)
      }
      if (record.destroyed || record.revealGeneration !== generation) {
        return
      }
      if (!record.pageReady && this.needsEmulation(record)) {
        return
      }
      this.unpark(record)
    })()
  }

  private unpark(record: PaneRecord): void {
    record.parked = false
    const restore = record.parkedRestore
    record.parkedRestore = null
    if (this.window.isDestroyed() || record.view.webContents.isDestroyed()) {
      return
    }
    this.placeView(record)
    const children = this.window.contentView.children.filter((child) => child !== record.view)
    const floor = this.aboveShellIndex(children)
    let index = floor
    if (restore === 'top') {
      index = children.length
    } else if (restore && restore !== 'bottom') {
      const below = children.indexOf(restore)
      index = below >= 0 ? below + 1 : floor
    }
    this.window.contentView.addChildView(record.view, Math.max(floor, Math.min(index, children.length)))
    this.options.onPaneLayerChanged?.()
  }

  /** Index just above the trusted shell, the first non-pane child. */
  private aboveShellIndex(children: ReadonlyArray<unknown>): number {
    const paneViews = new Set<unknown>([...this.panes.values()].map((record) => record.view))
    const shell = children.findIndex((child) => !paneViews.has(child))
    return shell >= 0 ? shell + 1 : 0
  }

  /**
   * Resolves once the page has produced a frame after the latest size and
   * emulation changes, or after a short cap. The script is a constant run in
   * an isolated world, so the page cannot observe or stall it beyond the cap.
   */
  private async waitForFreshFrame(record: PaneRecord, webContents: WebContents): Promise<void> {
    const timeout = new Promise<void>((resolve) => {
      setTimeout(resolve, PARKED_REVEAL_TIMEOUT_MS)
    })
    const frames = (async () => {
      // Re-read the latest command so retargets are included.
      let pending = record.emulationPending
      while (pending) {
        await pending
        pending = record.emulationPending === pending ? null : record.emulationPending
      }
      await webContents.executeJavaScriptInIsolatedWorld(
        FRAME_WAIT_WORLD_ID,
        [
          {
            code: 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'
          }
        ],
        false
      )
    })().catch(() => undefined)
    await Promise.race([frames, timeout])
  }

  private applyUserAgent(record: PaneRecord): boolean {
    if (record.destroyed || record.view.webContents.isDestroyed()) {
      return false
    }
    const next =
      userAgentForViewport(record.viewport, process.versions.chrome) ??
      record.defaultUserAgent
    if (next === record.appliedUserAgent) {
      return false
    }
    record.appliedUserAgent = next
    record.view.webContents.setUserAgent(next)
    return true
  }

  private applyEmulation(record: PaneRecord): void {
    const webContents = this.liveWebContents(record)
    if (!webContents || !record.pageReady) {
      // Enabling device emulation before a WebContentsView has loaded can crash
      // the renderer process on macOS. The load-stop handler applies the latest
      // viewport state once the page has a live surface.
      return
    }

    const mobile = usesMobileViewportBehavior(record.viewport)
    this.applyTouchEmulation(record, mobile)

    if (record.viewport.preset === 'responsive') {
      if (this.canvasZoom === 1) {
        if (record.lastEmulationSignature === 'responsive') {
          return
        }
        this.clearFixedEmulation(record)
        record.emulationEnabled = false
        record.appliedScale = 0
        record.lastEmulationSignature = 'responsive'
        return
      }

      const canvasSignature = `responsive-canvas:${this.canvasZoom}`
      if (record.lastEmulationSignature === canvasSignature) {
        return
      }
      this.applyFixedEmulation(
        record,
        { width: CANVAS_RESPONSIVE_WIDTH, height: CANVAS_RESPONSIVE_HEIGHT },
        this.canvasZoom,
        false,
        1,
        false
      )
      record.emulationEnabled = true
      record.appliedScale = this.canvasZoom
      record.lastEmulationSignature = canvasSignature
      return
    }

    const available = record.view.getBounds()
    const size = viewportContentSize(record.viewport)
    const scale = viewportDisplayScale(record.viewport, available)
    const signature = [
      record.viewport.preset,
      record.viewport.width,
      record.viewport.height,
      record.viewport.deviceScaleFactor,
      record.viewport.rotated === true ? 'rotated' : 'upright',
      mobile ? 'mobile' : 'desktop',
      scale
    ].join(':')
    if (record.lastEmulationSignature === signature) {
      return
    }

    // Chromium's mobile metrics path applies the viewport meta tag, touch
    // scrollbars, and coarse/no-hover media for phone/tablet presets while
    // keeping the exact CSS viewport and fit scale.
    this.applyFixedEmulation(
      record,
      size,
      scale,
      mobile,
      record.viewport.deviceScaleFactor,
      record.viewport.rotated === true
    )
    record.emulationEnabled = true
    record.appliedScale = scale
    record.lastEmulationSignature = signature
  }

  private applyFixedEmulation(
    record: PaneRecord,
    size: { width: number; height: number },
    scale: number,
    mobile: boolean,
    deviceScaleFactor: number,
    rotated: boolean
  ): void {
    const webContents = this.liveWebContents(record)
    if (!webContents) {
      return
    }
    const apply = async (): Promise<void> => {
      try {
        this.ensureDebugger(record, webContents)
        await webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
          width: size.width,
          height: size.height,
          deviceScaleFactor,
          mobile,
          scale,
          screenWidth: size.width,
          screenHeight: size.height,
          screenOrientation: {
            type: rotated ? 'landscapePrimary' : 'portraitPrimary',
            angle: rotated ? 90 : 0
          }
        })
      } catch (error) {
        record.lastEmulationSignature = ''
        if (!record.colorSchemeErrorLogged) {
          record.colorSchemeErrorLogged = true
          console.warn(`Could not apply the viewport to pane ${record.id}.`, error)
        }
      }
    }
    record.emulationPending = apply()
  }

  private clearFixedEmulation(record: PaneRecord): void {
    const webContents = this.liveWebContents(record)
    if (!webContents) {
      return
    }
    const apply = async (): Promise<void> => {
      try {
        this.ensureDebugger(record, webContents)
        await webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
      } catch (error) {
        record.lastEmulationSignature = ''
        if (!record.colorSchemeErrorLogged) {
          record.colorSchemeErrorLogged = true
          console.warn(`Could not clear the viewport emulation for pane ${record.id}.`, error)
        }
      }
    }
    record.emulationPending = apply()
  }

  private ensureDebugger(record: PaneRecord, webContents: WebContents): void {
    if (webContents.debugger.isAttached()) {
      return
    }
    webContents.debugger.attach('1.3')
    webContents.debugger.once('detach', () => {
      record.touchEmulationEnabled = null
      record.lastColorScheme = null
      record.lastEmulationSignature = ''
    })
  }

  private applyTouchEmulation(record: PaneRecord, enabled: boolean): void {
    if (record.touchEmulationEnabled === enabled) {
      return
    }
    const webContents = this.liveWebContents(record)
    if (!webContents) {
      return
    }
    record.touchEmulationEnabled = enabled
    const apply = async (): Promise<void> => {
      try {
        this.ensureDebugger(record, webContents)
        await webContents.debugger.sendCommand('Emulation.setTouchEmulationEnabled', {
          enabled,
          maxTouchPoints: enabled ? 5 : 1
        })
        await webContents.debugger.sendCommand('Emulation.setEmitTouchEventsForMouse', {
          enabled,
          configuration: 'mobile'
        })
      } catch (error) {
        record.touchEmulationEnabled = null
        if (!record.colorSchemeErrorLogged) {
          record.colorSchemeErrorLogged = true
          console.warn(`Could not apply touch emulation to pane ${record.id}.`, error)
        }
      }
    }
    void apply()
  }

  private load(record: PaneRecord, url: string): void {
    if (record.destroyed || record.view.webContents.isDestroyed()) {
      return
    }

    if (!isAllowedNavigationUrl(url)) {
      record.error = 'That address is not allowed.'
      record.view.setVisible(false)
      this.emitState()
      return
    }

    record.url = url
    record.title = fallbackTitle(url)
    record.error = null
    record.isLoading = true
    record.pageReady = false

    if (!record.hasBounds) {
      // Loading a WebContentsView before it has real bounds gives the page a
      // 0x0 initial viewport. Defer the first request until the shell has
      // measured the pane; navigate/reload calls replace the pending URL.
      record.pendingUrl = url
      this.syncVisibility(record)
      this.emitState()
      return
    }

    record.pendingUrl = null
    this.syncVisibility(record)

    void record.view.webContents.loadURL(url).catch(() => {
      // Failures are surfaced by did-fail-load. loadURL also rejects when a
      // navigation is superseded; that is not a pane error.
    })
    this.emitState()
  }

  private requirePane(paneId: string): PaneRecord | undefined {
    const record = this.panes.get(paneId)
    if (!record || record.destroyed || record.view.webContents.isDestroyed()) {
      return undefined
    }
    return record
  }

  private liveWebContents(record: PaneRecord): WebContents | null {
    if (record.destroyed) {
      return null
    }
    try {
      const webContents: WebContents | undefined = record.view?.webContents
      return webContents && !webContents.isDestroyed() ? webContents : null
    } catch {
      return null
    }
  }

  private destroyPane(
    record: PaneRecord,
    emitState = true,
    releaseProfile = true
  ): void {
    if (record.destroyed) {
      return
    }
    const webContents = this.liveWebContents(record)
    record.destroyed = true
    this.panes.delete(record.id)

    if (!this.window.isDestroyed()) {
      this.window.contentView.removeChildView(record.view)
    }

    if (webContents && !webContents.isDestroyed()) {
      webContents.removeAllListeners()
      webContents.closeDevTools()
      webContents.close()
    }

    if (releaseProfile) {
      this.options.onPaneRemoved?.(record.id, record.profile.id)
    }
    if (emitState) {
      this.emitState()
    }
  }

  private emitState(): void {
    if (this.destroyed) {
      return
    }
    this.options.onStateChanged(this.snapshot())
  }
}
