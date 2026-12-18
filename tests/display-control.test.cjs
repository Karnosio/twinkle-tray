const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const { getDisplays, describeDisplays, rememberLayout, arrangeDisplays, planLayout, getUsefulRates } = require(path.join(root, 'src/display-layout'))
const DisplayControl = require(path.join(root, 'src/display-control'))

const adapterId = { LowPart: 1234, HighPart: 0 }
const SOURCES = 4
const devicePathOf = name => `\\\\?\\DISPLAY#${name}#5&abc&0&UID${name}#{guid}`
const keyOf = name => `5&abc&0&UID${name}`

// Stands in for Windows: keeps a layout and reports it the way
// queryDisplayConfig() does with QDC_ALL_PATHS.
class FakeWindows {
    constructor(displays) {
        this.displays = displays.map((display, index) => ({ width: 3840, height: 2160, target: 4352 + index, source: index, active: true, x: 0, y: 0, ...display }))
        this.applied = []
        this.failures = []
        this.rateCalls = []
        this.rateFailures = []
    }

    async queryDisplayConfig() {
        const modeArray = []
        const sourceModes = {}
        for (const display of this.displays.filter(d => d.active)) {
            display.targetModeIdx = modeArray.push({
                value: { infoType: 'target', id: display.target, adapterId },
                buffer: Buffer.from(JSON.stringify({ target: display.name, hz: display.hz }))
            }) - 1
            sourceModes[display.source] ??= modeArray.push({
                value: { infoType: 'source', id: display.source, adapterId, sourceMode: { width: display.width, height: display.height, position: { x: display.x, y: display.y } } },
                buffer: Buffer.from(JSON.stringify({ width: display.width, height: display.height }))
            }) - 1
        }
        const pathArray = []
        for (const display of this.displays) {
            for (let source = 0; source < SOURCES; source++) {
                const active = display.active && display.source === source
                pathArray.push({
                    value: {
                        flags: active ? 1 : 0,
                        sourceInfo: { adapterId, id: source, modeInfoIdx: sourceModes[source] ?? 0xffffffff },
                        targetInfo: { adapterId, id: display.target, targetAvailable: !display.unplugged, modeInfoIdx: display.active ? display.targetModeIdx : 0xffffffff }
                    },
                    buffer: Buffer.from(JSON.stringify({ target: display.target, source }))
                })
            }
        }
        return {
            pathArray,
            modeArray,
            nameArray: this.displays.map(d => ({ adapterId, id: d.target, monitorFriendlyDeviceName: d.name, monitorDevicePath: d.unnamed ? '' : devicePathOf(d.name) }))
        }
    }

    async applyDisplayLayout(args) {
        this.applied.push(args)
        const failure = this.failures.shift()
        if (failure) throw failure
        if (args.extend) {
            this.displays.forEach((display, index) => Object.assign(display, { active: true, source: index }))
            return
        }
        for (const display of this.displays) display.active = false
        for (const entry of args.entries) {
            const { target, source } = JSON.parse(entry.pathBuffer)
            const display = this.displays.find(d => d.target === target)
            Object.assign(display, { active: true, source })
            if (entry.sourceModeBuffer) Object.assign(display, JSON.parse(entry.sourceModeBuffer), { x: entry.x, y: entry.y, hz: JSON.parse(entry.targetModeBuffer).hz })
        }
    }

    async listRefreshRates(sources) {
        return sources.map(({ id }) => {
            const display = this.displays.find(d => d.active && d.source === id)
            return (display ? { current: Math.floor(display.hz), rates: [59, 60, 119, 120, 144, 165] } : null)
        })
    }

    async setRefreshRate(args) {
        this.rateCalls.push(args)
        const failure = this.rateFailures.shift()
        if (failure) throw failure
        if (this.ignoreRates) return
        this.displays.find(d => d.active && d.source === args.source.id).hz = args.rate
    }

    // Stands in for windows-hdr, which only knows displays that are on
    get hdr() {
        const pathOf = d => `\\\\?\\DISPLAY#${d.name}#${keyOf(d.name)}`
        return {
            getDisplays: () => this.displays.filter(d => d.active).map(d => ({ path: pathOf(d), hdrSupported: d.hdrSupported !== false, hdrEnabled: !!d.hdrOn })),
            setHDREnabled: async (path, enabled) => {
                if (this.hdrResult !== undefined) return this.hdrResult
                this.displays.find(d => pathOf(d) === path).hdrOn = enabled
                return true
            }
        }
    }

    layout() {
        return Object.fromEntries(this.displays.filter(d => d.active).map(d => [d.name, { source: d.source, x: d.x, y: d.y, hz: d.hz }]))
    }
}

async function setup(displays, saved, options) {
    const windows = new FakeWindows(displays)
    const store = { layout: saved, read() { return this.layout }, write(layout) { this.layout = JSON.parse(JSON.stringify(layout)) } }
    const states = []
    const control = new DisplayControl({ api: windows, hdr: windows.hdr, store, onChange: state => states.push(state), log() { }, ...options })
    await control.refresh()
    return { windows, store, states, control }
}

// The layout this was written for: two 4K displays, the right one 9px lower
const LG = { name: 'LG', x: 0, y: 0, hz: 165 }
const M28U = { name: 'M28U', x: 3840, y: 9, hz: 144 }

test('lists connected displays, with the same keys as the monitors list', async () => {
    const { control } = await setup([LG, { ...M28U, active: false }, { name: 'GONE', active: false, unplugged: true }])
    const { displays } = control.getState()
    assert.deepEqual(displays.map(({ key, active, primary }) => ({ key, active, primary })), [
        { key: keyOf('LG'), active: true, primary: true },
        { key: keyOf('M28U'), active: false, primary: false }
    ])
    assert.deepEqual(displays[0].hwid, ['\\\\?\\DISPLAY', 'LG', keyOf('LG'), '{guid}'])
    assert.equal(displays[0].id, `\\\\?\\DISPLAY#LG#${keyOf('LG')}`)
})

test('a display comes back extended, where it was and with its refresh rate', async () => {
    const { windows, control } = await setup([LG, M28U])
    const before = windows.layout()

    assert.equal(await control.setActive(keyOf('M28U'), false), true)
    assert.deepEqual(windows.layout(), { LG: before.LG })

    assert.equal(await control.setActive(keyOf('M28U'), true), true)
    assert.deepEqual(windows.layout(), before)
    assert.ok(windows.applied.every(args => args.persistent))
})

test('turning off the primary display moves the other one to 0,0 and back', async () => {
    const { windows, control } = await setup([LG, M28U])
    const before = windows.layout()

    await control.showOnly(keyOf('M28U'))
    assert.deepEqual(windows.layout(), { M28U: { source: 1, x: 0, y: 0, hz: 144 } })
    assert.equal(control.getState().displays[1].primary, true)

    await control.extend()
    assert.deepEqual(windows.layout(), before)
    // The primary display has the highest priority again
    assert.deepEqual(windows.applied.at(-1).entries.map(({ x, y }) => [x, y]), [[0, 0], [3840, 9]])
})

test('showing only a display that is off switches to it', async () => {
    const { windows, control } = await setup([LG, M28U])
    await control.showOnly(keyOf('LG'))
    await control.showOnly(keyOf('M28U'))
    assert.deepEqual(Object.keys(windows.layout()), ['M28U'])
    assert.equal(windows.layout().M28U.hz, 144)
})

test('the layout survives a restart of the app', async () => {
    const first = await setup([LG, M28U])
    const before = first.windows.layout()
    await first.control.showOnly(keyOf('M28U'))

    const second = await setup([{ ...LG, active: false, hz: 60 }, { ...M28U, x: 0, y: 0 }], first.store.layout)
    await second.control.extend()
    assert.deepEqual(second.windows.layout(), before)
})

test('the last display stays on', async () => {
    const { windows, control } = await setup([LG, { ...M28U, active: false }])
    assert.equal(await control.setActive(keyOf('LG'), false), false)
    assert.equal(await control.showOnly('not connected'), false)
    assert.equal(control.getState().error, true)
    assert.deepEqual(windows.applied, [])
})

test('nothing is sent to Windows when nothing would change', async () => {
    const { windows, control } = await setup([LG, M28U])
    assert.equal(await control.extend(), true)
    assert.equal(await control.setActive(keyOf('LG'), true), true)
    assert.deepEqual(windows.applied, [])
})

test('quick changes run one after another', async () => {
    const { windows, control } = await setup([LG, M28U])
    const results = await Promise.all([control.setActive(keyOf('LG'), false), control.setActive(keyOf('M28U'), false), control.setActive(keyOf('LG'), true)])
    // The second one would have left nothing on
    assert.deepEqual(results, [true, false, true])
    assert.deepEqual(Object.keys(windows.layout()), ['LG', 'M28U'])
})

test('falls back to modes picked by Windows, then to its last extended layout', async () => {
    const { windows, control } = await setup([LG, M28U])
    await control.showOnly(keyOf('LG'))
    windows.applied = []
    windows.failures = [new Error('87'), new Error('1610')]
    assert.equal(await control.extend(), true)
    assert.equal(windows.applied.length, 3)
    assert.ok(windows.applied[0].entries[1].sourceModeBuffer)
    assert.equal(windows.applied[1].entries[1].sourceModeBuffer, undefined)
    assert.deepEqual(windows.applied[2], { extend: true })
})

test('a failure is reported and the displays stay as they were', async () => {
    const { windows, states, control } = await setup([LG, M28U])
    const before = windows.layout()
    windows.failures = [new Error('5'), new Error('5')]
    assert.equal(await control.setActive(keyOf('LG'), false), false)
    assert.deepEqual(windows.layout(), before)
    assert.deepEqual(states.slice(-2).map(({ busy, error }) => ({ busy, error })), [{ busy: true, error: false }, { busy: false, error: true }])
})

test('duplicated displays can be extended', async () => {
    const extended = await setup([LG, M28U])
    const before = extended.windows.layout()
    const { windows, control } = await setup([LG, { ...M28U, source: 0, x: 0, y: 0 }], extended.store.layout)
    assert.equal(control.getState().duplicated, true)
    await control.extend()
    assert.deepEqual(windows.layout(), before)
})

test('displays that were only ever duplicated end up side by side', async () => {
    const { windows, control } = await setup([LG, { ...M28U, source: 0, x: 0, y: 0 }])
    await control.extend()
    assert.deepEqual(windows.layout().M28U, { source: 1, x: 3840, y: 0, hz: 144 })
})

test('a display Windows cannot name is left on', async () => {
    const { windows, store, control } = await setup([LG, M28U, { name: 'X', x: -3840, y: 0, unnamed: true }])
    await control.setActive(keyOf('M28U'), false)
    assert.deepEqual(Object.keys(windows.layout()), ['LG', 'X'])
    assert.equal(Object.keys(store.layout).length, 2)
})

test('positions are kept while a display is off, modes are not', async () => {
    const { windows, store, control } = await setup([LG, M28U])
    await control.showOnly(keyOf('M28U'))
    Object.assign(windows.displays[1], { hz: 60, width: 2560, height: 1440 })
    await control.refresh()
    const saved = store.layout[devicePathOf('M28U')]
    assert.deepEqual([saved.x, saved.y, saved.width], [3840, 9, 2560])
    await control.extend()
    assert.deepEqual(windows.layout().M28U, { source: 1, x: 3840, y: 9, hz: 60 })
})

test('a saved source that is taken is replaced by a free one', async () => {
    const config = await new FakeWindows([{ ...LG, source: 1 }, { ...M28U, active: false }]).queryDisplayConfig()
    const displays = getDisplays(config)
    const saved = { [devicePathOf('M28U')]: { sourceId: 1, path: '', sourceMode: '', targetMode: '', width: 1, height: 1, x: 3840, y: 0 } }
    const entries = planLayout(displays, displays.map(d => d.devicePath), saved)
    assert.deepEqual(entries.map(entry => JSON.parse(entry.pathBuffer).source), [1, 0])
})

test('an unchanged layout is not saved again', async () => {
    const displays = getDisplays(await new FakeWindows([LG, M28U]).queryDisplayConfig())
    const saved = rememberLayout(displays)
    assert.equal(rememberLayout(displays, saved), saved)
    assert.equal(describeDisplays(displays).length, 2)
})

// Windows reports whole numbers, but the display runs at 165.058 Hz
const exactLG = { ...LG, hz: 165.058 }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('a confirmed refresh rate is saved and comes back with the display', async () => {
    const { windows, control } = await setup([exactLG, M28U], undefined, { confirmMs: 30 })
    assert.deepEqual(control.getState().displays.map(d => [d.refreshRate, d.refreshRates]), [[165, [60, 120, 144, 165]], [144, [60, 120, 144, 165]]])

    assert.equal(await control.setRefreshRate(keyOf('LG'), 120), true)
    const { pendingRate } = control.getState()
    assert.deepEqual([pendingRate.key, pendingRate.rate], [keyOf('LG'), 120])
    assert.ok(!windows.rateCalls[0].persistent)

    await control.confirmRefreshRate()
    assert.equal(windows.rateCalls[1].persistent, true)
    assert.equal(control.getState().pendingRate, false)
    await wait(60)
    assert.equal(windows.layout().LG.hz, 120)

    await control.showOnly(keyOf('M28U'))
    await control.extend()
    assert.deepEqual(windows.layout(), { LG: { source: 0, x: 0, y: 0, hz: 120 }, M28U: { source: 1, x: 3840, y: 9, hz: 144 } })
})

test('without an answer the exact old refresh rate comes back by itself', async () => {
    const { windows, states, control } = await setup([exactLG, M28U], undefined, { confirmMs: 30 })
    const before = windows.layout()
    await control.setRefreshRate(keyOf('LG'), 60)
    assert.equal(windows.layout().LG.hz, 60)
    await wait(80)
    await control.refresh()
    assert.deepEqual(windows.layout(), before)
    assert.equal(states.at(-1).pendingRate, false)
    assert.equal(states.at(-1).displays[0].refreshRate, 165)
})

test('a refresh rate can be reverted right away, and confirming later does nothing', async () => {
    const { windows, control } = await setup([exactLG, M28U])
    const before = windows.layout()
    await control.setRefreshRate(keyOf('M28U'), 60)
    await control.revertRefreshRate()
    await control.confirmRefreshRate()
    assert.deepEqual(windows.layout(), before)
    assert.equal(windows.rateCalls.length, 1)
})

test('changing the displays takes back an unconfirmed refresh rate', async () => {
    const { windows, control } = await setup([exactLG, M28U])
    const before = windows.layout()
    await control.setRefreshRate(keyOf('LG'), 60)
    await control.extend()
    assert.deepEqual(windows.layout(), before)
    assert.equal(control.getState().pendingRate, false)
})

test('refresh rates that fail or are ignored are taken back', async () => {
    const { windows, control } = await setup([exactLG, M28U])
    const before = windows.layout()
    windows.rateFailures = [new Error('-2')]
    assert.equal(await control.setRefreshRate(keyOf('LG'), 60), false)
    windows.ignoreRates = true
    assert.equal(await control.setRefreshRate(keyOf('LG'), 60), false)
    // Not offered
    assert.equal(await control.setRefreshRate(keyOf('LG'), 500), false)
    assert.deepEqual(windows.layout(), before)
    assert.deepEqual([control.getState().pendingRate, control.getState().error], [false, true])
})

test('if the exact layout is refused, the old whole refresh rate is used', async () => {
    const { windows, control } = await setup([exactLG, M28U])
    await control.setRefreshRate(keyOf('LG'), 60)
    windows.failures = [new Error('87')]
    await control.revertRefreshRate()
    assert.equal(windows.layout().LG.hz, 165)
    assert.deepEqual([windows.rateCalls.at(-1).rate, windows.rateCalls.at(-1).persistent], [165, true])
    assert.equal(control.getState().error, false)
})

test('displays that are off or duplicated have no refresh rates', async () => {
    const off = await setup([LG, { ...M28U, active: false }])
    assert.deepEqual(off.control.getState().displays.map(d => d.refreshRates.length), [4, 0])
    assert.equal(await off.control.setRefreshRate(keyOf('M28U'), 60), false)
    const duplicated = await setup([LG, { ...M28U, source: 0, x: 0, y: 0 }])
    assert.deepEqual(duplicated.control.getState().displays.map(d => d.refreshRates.length), [0, 0])
})

test('HDR is switched for one display', async () => {
    const { windows, control } = await setup([LG, M28U])
    const hdr = () => control.getState().displays.map(d => d.hdr)
    assert.equal(await control.setHDR(keyOf('M28U'), true), true)
    assert.deepEqual(hdr(), [false, true])
    assert.equal(await control.setHDR(keyOf('M28U'), false), true)
    assert.deepEqual(hdr(), [false, false])
    assert.deepEqual(windows.applied, [])
})

test('HDR that is unsupported, refused or ignored is reported', async () => {
    const { windows, control } = await setup([LG, { ...M28U, hdrSupported: false }, { name: 'OFF', active: false }])
    assert.deepEqual(control.getState().displays.map(d => d.hdrSupported), [true, false, false])
    assert.equal(await control.setHDR(keyOf('M28U'), true), false)
    assert.equal(await control.setHDR(keyOf('OFF'), true), false)
    for (const result of [false, true]) {
        windows.hdrResult = result
        assert.equal(await control.setHDR(keyOf('LG'), true), false)
    }
    assert.deepEqual([control.getState().error, control.getState().displays[0].hdr], [true, false])
})

test('a failing HDR module does not get in the way of the rest', async () => {
    const windows = new FakeWindows([LG, M28U])
    const hdr = { getDisplays() { throw new Error('broken') } }
    const control = new DisplayControl({ api: windows, hdr, store: { read() { }, write() { } }, log() { } })
    assert.equal(await control.showOnly(keyOf('LG')), true)
    assert.equal(control.getState().displays[0].hdrSupported, false)
})

test('almost equal refresh rates are left out unless one is in use', () => {
    const offered = [23, 24, 25, 29, 30, 48, 50, 59, 60, 75, 100, 119, 120, 144, 165]
    assert.deepEqual(getUsefulRates(offered, 165), [24, 25, 30, 48, 50, 60, 75, 100, 120, 144, 165])
    assert.ok(getUsefulRates(offered, 59).includes(59))
    assert.deepEqual(getUsefulRates([59, 144], 144), [59, 144])
})

const rect = (key, x, y, width = 1920, height = 1080) => ({ key, x, y, width, height })
const places = rects => Object.fromEntries(arrangeDisplays(rects).map(({ key, x, y }) => [key, [x, y]]))

test('arranging closes gaps, removes overlaps and keeps what already fits', () => {
    // Fits, including displays that only share a corner
    assert.deepEqual(places([rect('a', 0, 0), rect('b', 1920, 200), rect('c', -1920, -1080)]), { a: [0, 0], b: [1920, 200], c: [-1920, -1080] })
    // The middle one is gone
    assert.deepEqual(places([rect('a', 0, 0), rect('c', 3840, 100)]), { a: [0, 0], c: [1920, 100] })
    assert.deepEqual(places([rect('a', 0, 0), rect('c', 0, 2160)]), { a: [0, 0], c: [0, 1080] })
    // The primary one is gone, so the closest one takes its place
    assert.deepEqual(places([rect('b', 1920, 0), rect('c', -1920, 0)]), { b: [0, 0], c: [-1920, 0] })
    // Now wider than it was
    assert.deepEqual(places([rect('a', 0, 0, 3840, 2160), rect('b', 1920, 0)]), { a: [0, 0], b: [3840, 0] })
    assert.deepEqual(arrangeDisplays([]), [])
})

test('arranged displays never overlap and always touch', () => {
    let seed = 7
    const random = max => (seed = (seed * 48271) % 2147483647) % max
    for (let round = 0; round < 3000; round++) {
        const rects = Array.from({ length: 2 + random(4) }, (_, i) => rect(i, random(9000) - 4500, random(6000) - 3000, 800 + random(3000), 600 + random(2000)))
        const arranged = arrangeDisplays(rects)
        assert.equal(arranged.length, rects.length)
        assert.ok(arranged.some(({ x, y }) => x === 0 && y === 0))
        const reached = new Set([0])
        for (let pass = 0; pass < arranged.length; pass++) {
            arranged.forEach((a, i) => arranged.forEach((b, j) => {
                if (i === j) return
                const gapX = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width))
                const gapY = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height))
                assert.ok(Math.max(gapX, gapY) >= 0, `overlap in round ${round}: ${JSON.stringify(rects)}`)
                if (Math.max(gapX, gapY) === 0 && reached.has(i)) reached.add(j)
            }))
        }
        assert.equal(reached.size, arranged.length, `gap in round ${round}: ${JSON.stringify(rects)}`)
    }
})
