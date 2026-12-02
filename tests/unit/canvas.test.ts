import { describe, expect, it } from 'vitest'
import {
  CANVAS_GAP,
  CANVAS_HEADER_HEIGHT,
  CANVAS_ORIGIN,
  CANVAS_SHOWCASE_GAP,
  arrangeCanvasFrames,
  canvasContentSize,
  canvasFitView,
  canvasFramesInView,
  PANE_CHROME_MIN_SCALE,
  paneChromeLayout,
  placeNewCanvasFrames,
  canvasFrameSize,
  canvasPaneIdsInRect,
  clampCanvasPaneTop,
  defaultCanvasPositions,
  duplicateCanvasPosition,
  isValidCanvasPosition,
  snapCanvasRect
} from '../../src/shared/canvas'
import { normalizeWorkspaceLayout } from '../../src/shared/workspace'

const PANE_A = '11111111-1111-4111-8111-111111111111'
const PANE_B = '22222222-2222-4222-8222-222222222222'

describe('canvas layout helpers', () => {
  it('uses the declared responsive canvas size and adds header height', () => {
    expect(canvasContentSize({ preset: 'responsive', width: 0, height: 0, deviceScaleFactor: 1 })).toEqual({
      width: 560,
      height: 700
    })
    expect(canvasFrameSize({ preset: 'mobile', width: 390, height: 844, deviceScaleFactor: 3 })).toEqual({
      width: 390,
      height: 844 + CANVAS_HEADER_HEIGHT
    })
    expect(
      canvasFrameSize({
        preset: 'mobile',
        width: 390,
        height: 844,
        deviceScaleFactor: 3,
        rotated: true
      })
    ).toEqual({
      width: 844,
      height: 390 + CANVAS_HEADER_HEIGHT
    })
  })

  it('arranges missing panes in a deterministic row', () => {
    const positions = defaultCanvasPositions([
      { id: PANE_A, viewport: { preset: 'responsive', width: 0, height: 0, deviceScaleFactor: 1 } },
      { id: PANE_B, viewport: { preset: 'mobile', width: 390, height: 844, deviceScaleFactor: 3 } }
    ])
    expect(positions[PANE_A]).toEqual({ x: CANVAS_ORIGIN, y: CANVAS_ORIGIN })
    expect(positions[PANE_B]).toEqual({
      x: CANVAS_ORIGIN + 560 + CANVAS_GAP,
      y: CANVAS_ORIGIN
    })
  })

  it('accepts finite canvas coordinates only', () => {
    expect(isValidCanvasPosition({ x: -10, y: 40 })).toBe(true)
    expect(isValidCanvasPosition({ x: 0, y: 0 })).toBe(true)
    expect(isValidCanvasPosition({ x: Number.NaN, y: 0 })).toBe(false)
    expect(isValidCanvasPosition({ x: 0 })).toBe(false)
    expect(isValidCanvasPosition(null)).toBe(false)
  })

  it('snaps a dragged frame to neighboring edges and centers', () => {
    const target = { x: 600, y: 40, width: 400, height: 800 }

    expect(
      snapCanvasRect({ x: 596, y: 100, width: 300, height: 500 }, [target], 8)
    ).toMatchObject({
      x: 600,
      y: 100,
      snappedX: true,
      snappedY: false,
      guides: { vertical: [600], horizontal: [] },
      proximity: { vertical: [], horizontal: [40] }
    })

    expect(
      snapCanvasRect({ x: 720, y: 836, width: 100, height: 500 }, [target], 8)
    ).toMatchObject({
      x: 720,
      y: 840,
      snappedX: false,
      snappedY: true,
      guides: { vertical: [], horizontal: [840] },
      proximity: { vertical: [800], horizontal: [] }
    })
  })

  it('shows a proximity guide before the near-gap snap', () => {
    const target = { x: 0, y: 0, width: 400, height: 800 }
    const preview = snapCanvasRect({ x: 450, y: 1000, width: 300, height: 500 }, [target], {
      threshold: 8,
      nearThreshold: 24,
      nearGap: 16,
      proximityThreshold: 64
    })
    expect(preview.x).toBe(450)
    expect(preview.snappedX).toBe(false)
    expect(preview.guides).toEqual({ vertical: [], horizontal: [] })
    expect(preview.proximity).toEqual({ vertical: [400], horizontal: [] })
  })

  it('snaps to a near gap before the flush snap', () => {
    const target = { x: 0, y: 0, width: 400, height: 800 }
    const options = {
      threshold: 8,
      nearThreshold: 24,
      nearGap: 16,
      proximityThreshold: 64
    }

    const near = snapCanvasRect({ x: 420, y: 1000, width: 300, height: 500 }, [target], options)
    expect(near.x).toBe(416)
    expect(near.snappedX).toBe(true)
    expect(near.guides.vertical).toEqual([400])
    expect(near.proximity).toEqual({ vertical: [], horizontal: [] })

    const flush = snapCanvasRect({ x: 396, y: 1000, width: 300, height: 500 }, [target], options)
    expect(flush.x).toBe(400)
    expect(flush.snappedX).toBe(true)
    expect(flush.guides.vertical).toEqual([400])
    expect(flush.proximity).toEqual({ vertical: [], horizontal: [] })
  })

  it('snaps centers without moving beyond the threshold', () => {
    const target = { x: 100, y: 100, width: 400, height: 300 }
    const snapped = snapCanvasRect(
      { x: 700, y: 208, width: 100, height: 80 },
      [target],
      4
    )
    expect(snapped.x).toBe(700)
    expect(snapped.y).toBe(210)
    expect(snapped.guides).toEqual({ vertical: [], horizontal: [250] })

    expect(
      snapCanvasRect({ x: 700, y: 700, width: 100, height: 80 }, [target], 8)
    ).toEqual({
      x: 700,
      y: 700,
      guides: { vertical: [], horizontal: [] },
      proximity: { vertical: [], horizontal: [] },
      snappedX: false,
      snappedY: false
    })
  })

  it('returns the original frame for invalid input', () => {
    expect(
      snapCanvasRect({ x: 10, y: 20, width: 0, height: 100 }, [], 8)
    ).toEqual({
      x: 10,
      y: 20,
      guides: { vertical: [], horizontal: [] },
      proximity: { vertical: [], horizontal: [] },
      snappedX: false,
      snappedY: false
    })
  })

  it('places a duplicate beside its source and skips occupied slots', () => {
    const source = { x: 100, y: 50, width: 300, height: 500 }

    expect(duplicateCanvasPosition(source, [])).toEqual({
      x: 460,
      y: 50
    })

    expect(
      duplicateCanvasPosition(source, [
        { x: 460, y: 50, width: 300, height: 500 }
      ])
    ).toEqual({ x: 100, y: 610 })

    expect(
      duplicateCanvasPosition(source, [
        { x: 460, y: 50, width: 300, height: 500 },
        { x: 100, y: 610, width: 300, height: 500 }
      ])
    ).toEqual({ x: 100, y: 1170 })

    expect(
      duplicateCanvasPosition(source, [
        { x: 460, y: 600, width: 300, height: 500 }
      ])
    ).toEqual({ x: 460, y: 50 })
  })

  it('arranges frames in a horizontal row and vertical stack', () => {
    const frames = [
      { id: PANE_A, width: 300, height: 500 },
      { id: PANE_B, width: 200, height: 400 },
      { id: '33333333-3333-4333-8333-333333333333', width: 400, height: 300 }
    ]

    expect(arrangeCanvasFrames(frames, 'row')).toEqual({
      [PANE_A]: { x: CANVAS_ORIGIN, y: CANVAS_ORIGIN },
      [PANE_B]: { x: CANVAS_ORIGIN + 300 + CANVAS_GAP, y: CANVAS_ORIGIN },
      '33333333-3333-4333-8333-333333333333': {
        x: CANVAS_ORIGIN + 300 + CANVAS_GAP + 200 + CANVAS_GAP,
        y: CANVAS_ORIGIN
      }
    })

    expect(arrangeCanvasFrames(frames, 'stack')).toEqual({
      [PANE_A]: { x: CANVAS_ORIGIN, y: CANVAS_ORIGIN },
      [PANE_B]: { x: CANVAS_ORIGIN, y: CANVAS_ORIGIN + 500 + CANVAS_GAP },
      '33333333-3333-4333-8333-333333333333': {
        x: CANVAS_ORIGIN,
        y: CANVAS_ORIGIN + 500 + CANVAS_GAP + 400 + CANVAS_GAP
      }
    })
  })

  it('arranges frames in a two-column grid with aligned columns and rows', () => {
    const frames = [
      { id: PANE_A, width: 300, height: 500 },
      { id: PANE_B, width: 200, height: 400 },
      { id: '33333333-3333-4333-8333-333333333333', width: 400, height: 300 }
    ]

    expect(arrangeCanvasFrames(frames, 'grid')).toEqual({
      [PANE_A]: { x: CANVAS_ORIGIN, y: CANVAS_ORIGIN },
      [PANE_B]: { x: CANVAS_ORIGIN + 400 + CANVAS_GAP, y: CANVAS_ORIGIN },
      '33333333-3333-4333-8333-333333333333': {
        x: CANVAS_ORIGIN,
        y: CANVAS_ORIGIN + 500 + CANVAS_GAP
      }
    })
  })

  it('packs showcase rows tightly and centers shorter rows', () => {
    const frames = [
      { id: PANE_A, width: 1000, height: 700 },
      { id: PANE_B, width: 1000, height: 700 },
      { id: '33333333-3333-4333-8333-333333333333', width: 1000, height: 700 }
    ]

    expect(arrangeCanvasFrames(frames, 'showcase')).toEqual({
      [PANE_A]: { x: CANVAS_ORIGIN, y: CANVAS_ORIGIN },
      [PANE_B]: {
        x: CANVAS_ORIGIN + 1000 + CANVAS_SHOWCASE_GAP,
        y: CANVAS_ORIGIN
      },
      '33333333-3333-4333-8333-333333333333': {
        x: CANVAS_ORIGIN + (1000 + CANVAS_SHOWCASE_GAP) / 2,
        y: CANVAS_ORIGIN + 700 + CANVAS_SHOWCASE_GAP
      }
    })
  })

  it('selects frames overlapping a marquee rectangle', () => {
    const frames = [
      { id: PANE_A, x: 40, y: 40, width: 300, height: 500 },
      { id: PANE_B, x: 400, y: 40, width: 300, height: 500 },
      { id: '33333333-3333-4333-8333-333333333333', x: 40, y: 600, width: 300, height: 500 }
    ]

    expect(canvasPaneIdsInRect(frames, { x: 20, y: 20, width: 350, height: 550 })).toEqual([
      PANE_A
    ])
    expect(canvasPaneIdsInRect(frames, { x: 20, y: 20, width: 720, height: 550 })).toEqual([
      PANE_A,
      PANE_B
    ])
    expect(canvasPaneIdsInRect(frames, { x: 340, y: 0, width: 60, height: 40 })).toEqual([])
    expect(canvasPaneIdsInRect(frames, { x: 0, y: 0, width: 0, height: 10 })).toEqual([])
  })

  it('returns no positions for an empty or invalid arrangement', () => {
    expect(arrangeCanvasFrames([], 'row')).toEqual({})
    expect(
      arrangeCanvasFrames([{ id: PANE_A, width: 0, height: 500 }], 'row')
    ).toEqual({})
  })

  it('normalizes canvas mode and drops unknown or invalid positions', () => {
    const layout = normalizeWorkspaceLayout(
      {
        mode: 'canvas',
        columns: 2,
        gridOrder: [PANE_A],
        freeformOrder: [PANE_A],
        freeform: {},
        canvas: {
          [PANE_A]: { x: 120, y: 80 },
          unknown: { x: 10, y: 10 },
          [PANE_B]: { x: 'nope', y: 10 }
        }
      },
      [PANE_A, PANE_B]
    )

    expect(layout.mode).toBe('canvas')
    expect(layout.canvas).toEqual({ [PANE_A]: { x: 120, y: 80 } })
    expect(layout.gridOrder).toEqual([PANE_A, PANE_B])
  })
})

describe('clampCanvasPaneTop', () => {
  it('keeps a dragged pane below the workspace top inset', () => {
    expect(clampCanvasPaneTop({ x: 10, y: -100 }, { x: 0, y: 20 }, 1, 24)).toEqual({
      x: 10,
      y: 4
    })
  })

  it('accounts for canvas pan and zoom', () => {
    expect(clampCanvasPaneTop({ x: -5, y: 10 }, { x: 100, y: -40 }, 2, 24)).toEqual({
      x: -5,
      y: 32
    })
  })

  it('leaves panes that are already visible unchanged', () => {
    const position = { x: 40, y: 100 }
    expect(clampCanvasPaneTop(position, { x: 0, y: 0 }, 1, 24)).toBe(position)
  })
})

describe('canvasFitView', () => {
  const options = { padding: 24, bottomInset: 76, minZoom: 0.25, maxZoom: 2 }
  const twoPanes = { x: 40, y: 40, width: 1180, height: 764 }
  const workspace = { width: 1280, height: 819 }
  const minimap = { width: 217, height: 143 }

  function screenRect(view: { zoom: number; pan: { x: number; y: number } }, bounds: typeof twoPanes) {
    return {
      left: view.pan.x + bounds.x * view.zoom,
      top: view.pan.y + bounds.y * view.zoom,
      right: view.pan.x + (bounds.x + bounds.width) * view.zoom,
      bottom: view.pan.y + (bounds.y + bounds.height) * view.zoom
    }
  }

  it('keeps content clear of the bottom bar and padding without a corner overlay', () => {
    const view = canvasFitView(twoPanes, workspace, { ...options, corner: null })
    expect(view).not.toBeNull()
    const rect = screenRect(view!, twoPanes)
    expect(rect.top).toBeGreaterThanOrEqual(23.5)
    expect(rect.left).toBeGreaterThanOrEqual(23.5)
    expect(rect.right).toBeLessThanOrEqual(1280 - 23.5)
    expect(rect.bottom).toBeLessThanOrEqual(819 - 76 + 0.5)
  })

  it('never lets the bottom-right overlay cover content', () => {
    const view = canvasFitView(twoPanes, workspace, { ...options, corner: minimap })
    const rect = screenRect(view!, twoPanes)
    const clearOfCorner =
      rect.right <= 1280 - minimap.width + 0.5 || rect.bottom <= 819 - minimap.height + 0.5
    expect(clearOfCorner).toBe(true)
    const plain = canvasFitView(twoPanes, workspace, { ...options, corner: null })
    expect(view!.zoom).toBeLessThan(plain!.zoom)
  })

  it('keeps the plain fit when content does not reach the corner', () => {
    const phone = { x: 40, y: 40, width: 393, height: 916 }
    const withCorner = canvasFitView(phone, workspace, { ...options, corner: minimap })
    const plain = canvasFitView(phone, workspace, { ...options, corner: null })
    expect(withCorner).toEqual(plain)
  })

  it('reserves a right column when that keeps content larger', () => {
    const tall = { x: 0, y: 0, width: 600, height: 1600 }
    const view = canvasFitView(tall, { width: 900, height: 900 }, { ...options, corner: minimap })
    const rect = screenRect(view!, tall)
    expect(rect.bottom).toBeGreaterThan(900 - minimap.height)
    expect(rect.right).toBeLessThanOrEqual(900 - minimap.width + 0.5)
  })

  it('never zooms above 100% and rejects invalid input', () => {
    const small = { x: 0, y: 0, width: 200, height: 200 }
    expect(canvasFitView(small, workspace, { ...options, corner: minimap })!.zoom).toBe(1)
    expect(canvasFitView({ ...small, width: 0 }, workspace, { ...options, corner: null })).toBeNull()
    expect(canvasFitView(small, { width: 0, height: 0 }, { ...options, corner: null })).toBeNull()
  })
})

describe('paneChromeLayout', () => {
  it('scales the full header with the canvas at or above the minimum chrome scale', () => {
    expect(paneChromeLayout(1, 560)).toEqual({ mode: 'full', scale: 1, width: 560, height: 64 })
    expect(paneChromeLayout(PANE_CHROME_MIN_SCALE, 560).mode).toBe('full')
  })

  it('holds a compact header at the minimum scale inside the same screen band', () => {
    const layout = paneChromeLayout(0.6, 560)
    expect(layout.mode).toBe('compact')
    expect(layout.scale).toBeCloseTo(PANE_CHROME_MIN_SCALE)
    // Screen footprint equals the world header band at this zoom.
    expect(layout.width * layout.scale).toBeCloseTo(560 * 0.6)
    expect(layout.height * layout.scale).toBeCloseTo(64 * 0.6)
    // A 28 px button stays at least 24 px on screen.
    expect(28 * layout.scale).toBeGreaterThanOrEqual(24 - 1e-9)
    // The compact row (32 px) still fits the band.
    expect(layout.height).toBeGreaterThanOrEqual(32 - 1e-9)
  })

  it('falls back to a readable title-only label when a compact row no longer fits', () => {
    expect(paneChromeLayout(PANE_CHROME_MIN_SCALE / 2, 560).mode).toBe('compact')
    const label = paneChromeLayout(0.25, 560)
    expect(label.mode).toBe('label')
    expect(label.scale).toBeCloseTo(PANE_CHROME_MIN_SCALE)
    expect(label.height * label.scale).toBeCloseTo(64 * 0.25)
    expect(label.width * label.scale).toBeCloseTo(560 * 0.25)
  })
})

describe('canvasFramesInView', () => {
  const frames = [{ x: 40, y: 40, width: 560, height: 764 }]
  it('reports whether every frame is fully visible', () => {
    expect(canvasFramesInView(frames, { pan: { x: 0, y: 0 }, zoom: 0.5 }, { width: 800, height: 600 })).toBe(true)
    expect(canvasFramesInView(frames, { pan: { x: 0, y: 0 }, zoom: 1 }, { width: 800, height: 600 })).toBe(false)
    expect(canvasFramesInView(frames, { pan: { x: -100, y: 0 }, zoom: 0.5 }, { width: 800, height: 600 })).toBe(false)
  })
})

describe('placeNewCanvasFrames', () => {
  const frame = (id: string) => ({ id, width: 560, height: 764 })
  const aspect = 1232 / 723

  function boundsOf(rects: Array<{ x: number; y: number; width: number; height: number }>) {
    const minX = Math.min(...rects.map((r) => r.x))
    const minY = Math.min(...rects.map((r) => r.y))
    const maxX = Math.max(...rects.map((r) => r.x + r.width))
    const maxY = Math.max(...rects.map((r) => r.y + r.height))
    return { width: maxX - minX, height: maxY - minY }
  }

  it('wraps a large batch into a grid that fits the 25% minimum zoom', () => {
    const existing = [
      { x: 40, y: 40, width: 560, height: 764 },
      { x: 660, y: 40, width: 560, height: 764 }
    ]
    const added = Array.from({ length: 14 }, (_, index) => frame(`p${index}`))
    const positions = placeNewCanvasFrames(existing, added, aspect)
    const rects = [
      ...existing,
      ...added.map((item) => ({ ...positions[item.id]!, width: item.width, height: item.height }))
    ]
    const size = boundsOf(rects)
    expect(Math.min(1232 / size.width, 723 / size.height)).toBeGreaterThanOrEqual(0.25)
    // Continues the existing row first.
    expect(positions.p0).toEqual({ x: 1280, y: 40 })
    // No overlaps.
    for (const [i, a] of rects.entries()) {
      for (const b of rects.slice(i + 1)) {
        const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
        expect(overlap).toBe(false)
      }
    }
  })

  it('starts at the canvas origin on an empty canvas and keeps two panes side by side', () => {
    const positions = placeNewCanvasFrames([], [frame('a'), frame('b')], aspect)
    expect(positions.a).toEqual({ x: 40, y: 40 })
    expect(positions.b).toEqual({ x: 660, y: 40 })
  })

  it('skips past frames a user moved into the next slot', () => {
    const existing = [
      { x: 40, y: 40, width: 560, height: 764 },
      { x: 700, y: 60, width: 560, height: 764 }
    ]
    const positions = placeNewCanvasFrames(existing, [frame('c')], 3)
    const placed = { ...positions.c!, width: 560, height: 764 }
    for (const other of existing) {
      const overlap =
        placed.x < other.x + other.width && other.x < placed.x + placed.width &&
        placed.y < other.y + other.height && other.y < placed.y + placed.height
      expect(overlap).toBe(false)
    }
  })

  it('ignores invalid frames', () => {
    expect(placeNewCanvasFrames([], [{ id: 'x', width: 0, height: 10 }], aspect)).toEqual({})
  })
})
