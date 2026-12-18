// Works out which displays are connected and how the desktop should be laid out
// when one is turned on or off. Nothing in here talks to Windows: it reads the
// result of win32-displayconfig's queryDisplayConfig() and returns entries for
// its applyDisplayLayout().

const PATH_ACTIVE = 1

const adapterKey = adapterId => `${adapterId.HighPart}:${adapterId.LowPart}`
const sourceKey = path => `${adapterKey(path.value.sourceInfo.adapterId)}/${path.value.sourceInfo.id}`
const isActive = path => (path.value.flags & PATH_ACTIVE) === PATH_ACTIVE

// Split the same way as getMonitorsWin32(), so keys match the monitors list
function parseDevicePath(devicePath) {
    const hwid = devicePath.split("#")
    if (hwid.length < 3) return false
    hwid[2] = hwid[2].split("_")[0]
    return { key: hwid[2], hwid, id: `${hwid[0]}#${hwid[1]}#${hwid[2]}` }
}

// Lists every connected display, including those Windows isn't using.
function getDisplays(config) {
    const displays = new Map()

    for (const path of config.pathArray) {
        const { targetInfo } = path.value
        const active = isActive(path)
        if (!active && !targetInfo.targetAvailable) continue

        const nameInfo = config.nameArray.find(info => (
            info.id === targetInfo.id
            && adapterKey(info.adapterId) === adapterKey(targetInfo.adapterId)
            && info.monitorDevicePath.length > 0
        ))
        let devicePath = nameInfo?.monitorDevicePath
        let parsed = (devicePath ? parseDevicePath(devicePath) : false)
        if (!parsed) {
            // Keep track of a display Windows is using but can't name, or
            // changing another display would turn it off.
            if (!active) continue
            devicePath = `${adapterKey(targetInfo.adapterId)}/${targetInfo.id}`
            parsed = { key: devicePath, hwid: [], id: devicePath, unnamed: true }
        }

        let display = displays.get(devicePath)
        if (!display) {
            display = {
                ...parsed,
                devicePath,
                name: nameInfo?.monitorFriendlyDeviceName || "",
                active: false,
                activePath: undefined,
                paths: []
            }
            displays.set(devicePath, display)
        }
        display.paths.push(path)

        if (active) {
            display.active = true
            display.activePath = path
            display.sourceMode = config.modeArray[path.value.sourceInfo.modeInfoIdx]
            display.targetMode = config.modeArray[targetInfo.modeInfoIdx]
            if (display.sourceMode?.value.infoType !== "source") display.sourceMode = undefined
            if (display.targetMode?.value.infoType !== "target") display.targetMode = undefined
        }
    }

    return [...displays.values()]
}

// Whether two active displays show the same picture
function hasDuplicates(displays) {
    const sources = displays.filter(display => display.active).map(display => sourceKey(display.activePath))
    return new Set(sources).size !== sources.length
}

// What the windows need to know about each display
function describeDisplays(displays) {
    return displays.map(({ key, id, hwid, name, active, sourceMode, refreshRate = 0, refreshRates = [], hdrSupported = false, hdr = false }) => {
        const position = sourceMode?.value.sourceMode.position
        return { key, id, hwid, name, active, primary: (active && position?.x === 0 && position?.y === 0), refreshRate, refreshRates, hdrSupported, hdr }
    })
}

// Windows lists 59.94 Hz as 59 next to 60, and so on. Only keep those if
// they're in use, since the difference can't be seen.
function getUsefulRates(rates, current) {
    const fractional = rate => ((rate + 1) % 24 === 0 || (rate + 1) % 30 === 0)
    return rates.filter(rate => rate === current || !(fractional(rate) && rates.includes(rate + 1)))
}

// Adds the current modes and positions to a saved layout, so a display can
// later be turned back on the way it was. Returns the saved layout itself if
// there was nothing new.
function rememberLayout(displays, saved = {}) {
    const next = { ...saved }

    // Positions only make sense together. While a display is off the others
    // are moved to fill its place, so keep the last positions from when every
    // display was on.
    const keepPositions = hasDuplicates(displays) || displays.some(display => !display.active && saved[display.devicePath])

    for (const display of displays) {
        // The path of an unnamed display isn't the same after a restart
        if (!display.active || display.unnamed || !display.sourceMode || !display.targetMode) continue
        const { width, height, position } = display.sourceMode.value.sourceMode
        const previous = saved[display.devicePath]
        next[display.devicePath] = {
            path: display.activePath.buffer.toString("base64"),
            sourceMode: display.sourceMode.buffer.toString("base64"),
            targetMode: display.targetMode.buffer.toString("base64"),
            sourceId: display.activePath.value.sourceInfo.id,
            width,
            height,
            x: (keepPositions && previous ? previous.x : position.x),
            y: (keepPositions && previous ? previous.y : position.y)
        }
    }

    return (JSON.stringify(next) === JSON.stringify(saved) ? saved : next)
}

const right = rect => rect.x + rect.width
const bottom = rect => rect.y + rect.height
const overlapsX = (a, b) => a.x < right(b) && b.x < right(a)
const overlapsY = (a, b) => a.y < bottom(b) && b.y < bottom(a)
const overlaps = (a, b) => overlapsX(a, b) && overlapsY(a, b)
// Windows also accepts displays that only share a corner
const touches = (a, b) => (
    !overlaps(a, b) && a.x <= right(b) && b.x <= right(a) && a.y <= bottom(b) && b.y <= bottom(a)
)

function distance(a, b) {
    const dx = Math.max(0, b.x - right(a), a.x - right(b))
    const dy = Math.max(0, b.y - bottom(a), a.y - bottom(b))
    return dx + dy
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

// Moves a rectangle the shortest way to the side of another one
function attach(rect, to) {
    const dx = Math.max(to.x - right(rect), rect.x - right(to))
    const dy = Math.max(to.y - bottom(rect), rect.y - bottom(to))
    const moved = { ...rect }
    if (dx >= dy || overlaps(rect, to)) {
        moved.x = (rect.x + rect.width / 2 < to.x + to.width / 2 ? to.x - rect.width : right(to))
        if (!overlapsY(moved, to)) moved.y = clamp(rect.y, to.y, Math.max(to.y, bottom(to) - rect.height))
    } else {
        moved.y = (rect.y + rect.height / 2 < to.y + to.height / 2 ? to.y - rect.height : bottom(to))
        if (!overlapsX(moved, to)) moved.x = clamp(rect.x, to.x, Math.max(to.x, right(to) - rect.width))
    }
    return moved
}

// Windows needs a display at 0,0 (the primary one) and no gaps or overlaps. If
// it has to fix that itself, the result is undefined. Displays that already
// fit together keep their places relative to each other.
function arrangeDisplays(rects) {
    if (rects.length === 0) return []
    const primary = rects.find(rect => rect.x === 0 && rect.y === 0)
        || rects.reduce((best, rect) => (Math.hypot(rect.x, rect.y) < Math.hypot(best.x, best.y) ? rect : best))

    const moved = rects.map(rect => ({ ...rect, x: rect.x - primary.x, y: rect.y - primary.y }))
    const origin = moved.find(rect => rect.key === primary.key)
    const placed = [origin]
    const waiting = moved.filter(rect => rect !== origin)

    while (waiting.length) {
        const fits = rect => placed.some(other => touches(rect, other)) && !placed.some(other => overlaps(rect, other))
        let next = waiting.find(fits)
        if (next) {
            placed.push(next)
        } else {
            // Nothing fits as it is, so move the one closest to the rest
            const nearest = rect => Math.min(...placed.map(other => distance(rect, other)))
            next = waiting.reduce((best, rect) => (nearest(rect) < nearest(best) ? rect : best))
            const neighbor = placed.reduce((best, other) => (distance(next, other) < distance(next, best) ? other : best))
            let candidate = attach(next, neighbor)
            if (placed.some(other => overlaps(candidate, other))) {
                // No room there. The right edge is always free.
                const rightmost = placed.reduce((best, other) => (right(other) > right(best) ? other : best))
                candidate = { ...next, x: right(rightmost), y: rightmost.y }
            }
            placed.push(candidate)
        }
        waiting.splice(waiting.indexOf(next), 1)
    }

    return rects.map(rect => placed.find(other => other.key === rect.key))
}

// Builds the entries that leave exactly the wanted displays on.
//   wanted: device paths
//   saved: from rememberLayout()
//   separate: give displays that duplicate each other a picture of their own
//   useSavedModes: false lets Windows pick the modes of displays being turned on
function planLayout(displays, wanted, saved = {}, { separate = false, useSavedModes = true } = {}) {
    const chosen = displays.filter(display => wanted.includes(display.devicePath))
    if (chosen.length === 0) throw new Error("At least one display has to stay on.")

    // Displays that are already on keep their source, so they go first
    chosen.sort((a, b) => Number(b.active) - Number(a.active))

    const usedSources = new Set()
    const planned = chosen.map(display => {
        const memory = saved[display.devicePath]
        let path = display.activePath
        const duplicates = (path && usedSources.has(sourceKey(path)))

        if (!path || (separate && duplicates)) {
            const free = display.paths.filter(candidate => !usedSources.has(sourceKey(candidate)))
            path = free.find(candidate => candidate.value.sourceInfo.id === memory?.sourceId)
                || free.sort((a, b) => a.value.sourceInfo.id - b.value.sourceInfo.id)[0]
            if (!path) throw new Error(`The graphics card can't drive another display (${display.name}).`)
        }
        usedSources.add(sourceKey(path))

        const entry = { pathBuffer: path.buffer }
        let rect
        if (display.active && display.sourceMode && display.targetMode && path === display.activePath) {
            const { width, height, position } = display.sourceMode.value.sourceMode
            entry.savedPathBuffer = display.activePath.buffer
            entry.sourceModeBuffer = display.sourceMode.buffer
            entry.targetModeBuffer = display.targetMode.buffer
            rect = { width, height, x: memory?.x ?? position.x, y: memory?.y ?? position.y }
        } else if (memory && useSavedModes) {
            entry.savedPathBuffer = Buffer.from(memory.path, "base64")
            entry.sourceModeBuffer = Buffer.from(memory.sourceMode, "base64")
            entry.targetModeBuffer = Buffer.from(memory.targetMode, "base64")
            rect = { width: memory.width, height: memory.height, x: memory.x, y: memory.y }
        }
        return { source: sourceKey(path), entry, rect }
    })

    // Displays that show the same picture are one rectangle on the desktop
    const rects = new Map()
    for (const { source, rect } of planned) {
        if (rect && !rects.has(source)) rects.set(source, { key: source, ...rect })
    }
    const arranged = arrangeDisplays([...rects.values()])
    for (const { source, entry, rect } of planned) {
        if (!rect) continue
        const place = arranged.find(other => other.key === source)
        entry.x = place.x
        entry.y = place.y
    }

    // Windows takes the order as the priority of the displays
    const isPrimary = entry => entry.x === 0 && entry.y === 0
    return planned.map(({ entry }) => entry).sort((a, b) => Number(isPrimary(b)) - Number(isPrimary(a)))
}

module.exports = { getDisplays, hasDuplicates, describeDisplays, getUsefulRates, rememberLayout, arrangeDisplays, planLayout }
