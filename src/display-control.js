const { getDisplays, hasDuplicates, describeDisplays, getUsefulRates, rememberLayout, planLayout } = require("./display-layout")

const getSource = display => {
    const { adapterId, id } = display.activePath.value.sourceInfo
    return { adapterId, id }
}

// Turns displays on and off in Windows, like "Disconnect this display" and
// "Extend desktop to this display" in the Windows settings. This is separate
// from the DDC/CI power state, which leaves the desktop on a dark display.
// Also changes refresh rates and HDR.
class DisplayControl {
    // api: win32-displayconfig
    // hdr: windows-hdr
    // store: { read(), write(layout) } keeps the layout between sessions
    // onChange: called with getState() when there's something new to show
    // confirmMs: how long a new refresh rate is used without being confirmed
    constructor({ api, hdr, store, onChange = () => { }, log = console.log, confirmMs = 15000 }) {
        this.api = api
        this.hdr = hdr
        this.store = store
        this.onChange = onChange
        this.log = log
        this.confirmMs = confirmMs
        this.displays = []
        this.pendingRate = false
        this.busy = false
        this.error = false
        this.lastSent = ""
        this.queue = Promise.resolve()
        this.pendingRefresh = false
        this.saved = {}
        try {
            this.saved = store.read() || {}
        } catch (e) {
            this.log("Couldn't read the saved display layout.", e)
        }
    }

    getState() {
        return {
            displays: describeDisplays(this.displays),
            duplicated: hasDuplicates(this.displays),
            busy: this.busy,
            error: this.error,
            pendingRate: (this.pendingRate ? { key: this.pendingRate.key, rate: this.pendingRate.rate, until: this.pendingRate.until } : false)
        }
    }

    notify() {
        const state = this.getState()
        const json = JSON.stringify(state)
        if (json === this.lastSent) return
        this.lastSent = json
        this.onChange(state)
    }

    async update() {
        this.displays = getDisplays(await this.api.queryDisplayConfig())
        const saved = rememberLayout(this.displays, this.saved)
        if (saved !== this.saved) {
            this.saved = saved
            try {
                this.store.write(saved)
            } catch (e) {
                this.log("Couldn't save the display layout.", e)
            }
        }
        await this.updateRates()
        this.updateHDR()
    }

    updateHDR() {
        try {
            const states = this.hdr.getDisplays()
            for (const display of this.displays) {
                const state = states.find(({ path }) => path === display.id)
                display.hdrSupported = (state?.hdrSupported === true)
                display.hdr = (state?.hdrEnabled === true)
            }
        } catch (e) {
            this.log("Couldn't read the HDR state.", e)
        }
    }

    async updateRates() {
        // Duplicated displays share one refresh rate setting. Leave that to Windows.
        const displays = (hasDuplicates(this.displays) ? [] : this.displays.filter(display => display.active))
        if (displays.length === 0) return
        try {
            const results = await this.api.listRefreshRates(displays.map(getSource))
            displays.forEach((display, index) => {
                if (!results[index]) return
                display.refreshRate = results[index].current
                display.refreshRates = getUsefulRates(results[index].rates, results[index].current)
            })
        } catch (e) {
            this.log("Couldn't list the refresh rates.", e)
        }
    }

    // Reads the displays again. Runs after any change that's in progress.
    // Windows sends several events per change, so those share one refresh.
    refresh() {
        if (this.pendingRefresh) return this.pendingRefresh
        this.pendingRefresh = this.enqueue(async () => {
            this.pendingRefresh = false
            try {
                await this.update()
            } catch (e) {
                this.log("Couldn't list the displays.", e)
            }
            this.notify()
        })
        return this.pendingRefresh
    }

    clearError() {
        this.error = false
        this.notify()
    }

    // One at a time, since each change starts from the result of the last one
    enqueue(job) {
        const result = this.queue.then(job)
        this.queue = result.catch(() => { })
        return result
    }

    setActive(key, active) {
        return this.change(`${active ? "Connecting" : "Disconnecting"} ${key}`, () => (
            this.displays.filter(display => (display.key === key ? active : display.active))
        ))
    }

    showOnly(key) {
        return this.change(`Showing only on ${key}`, () => this.displays.filter(display => display.key === key))
    }

    extend() {
        return this.change("Extending to all displays", () => this.displays, { extend: true })
    }

    // Resolves true if the wanted displays are the ones in use afterwards
    change(description, getWanted, { extend = false } = {}) {
        return this.run(description, async () => {
            const wanted = getWanted().map(display => display.devicePath)
            if (this.isInUse(wanted, extend)) return
            if (wanted.length === 0) throw new Error("At least one display has to stay on.")
            await this.apply(wanted, extend)
        })
    }

    setHDR(key, enabled) {
        return this.run(`Turning HDR ${enabled ? "on" : "off"} for ${key}`, async () => {
            const find = () => this.displays.find(display => display.key === key)
            if (!find()?.hdrSupported) throw new Error("This display doesn't support HDR.")
            if (find().hdr === enabled) return
            if (!await this.hdr.setHDREnabled(find().id, enabled)) throw new Error("Windows refused to change HDR.")
            await this.update()
            if (find()?.hdr !== enabled) throw new Error("Windows didn't change HDR.")
        })
    }

    // Uses another refresh rate until confirmMs is over. A display can stay
    // dark at a rate Windows offers, for example because of the cable, so the
    // old rate comes back unless someone can see the question and confirms.
    setRefreshRate(key, rate) {
        return this.run(`Setting ${key} to ${rate} Hz`, async () => {
            const display = this.displays.find(other => other.key === key)
            if (!display?.refreshRates?.includes(rate)) throw new Error("This refresh rate isn't available.")
            if (display.refreshRate === rate) return

            const pending = {
                key,
                rate,
                source: getSource(display),
                previous: display.refreshRate,
                // Windows only knows whole numbers here. This has the exact rate.
                entries: planLayout(this.displays, this.displays.filter(other => other.active).map(other => other.devicePath))
            }
            this.pendingRate = pending
            try {
                await this.api.setRefreshRate({ source: pending.source, rate })
                await this.update()
                if (this.displays.find(other => other.key === key)?.refreshRate !== rate) throw new Error("Windows didn't use the refresh rate.")
            } catch (e) {
                await this.restoreRate()
                throw e
            }
            pending.until = Date.now() + this.confirmMs
            pending.timeout = setTimeout(() => this.revertRefreshRate(), this.confirmMs)
        })
    }

    confirmRefreshRate() {
        // Stop the clock right away, the queue may be busy
        clearTimeout(this.pendingRate?.timeout)
        return this.enqueue(async () => {
            const pending = this.pendingRate
            if (!pending) return
            clearTimeout(pending.timeout)
            this.pendingRate = false
            try {
                // It's already in use. This makes Windows remember it.
                await this.api.setRefreshRate({ source: pending.source, rate: pending.rate, persistent: true })
                this.log(`Keeping ${pending.rate} Hz.`)
            } catch (e) {
                this.log("Couldn't save the refresh rate.", e)
                this.error = true
            }
            this.notify()
        })
    }

    revertRefreshRate() {
        return this.enqueue(async () => {
            await this.restoreRate()
            this.notify()
        })
    }

    async restoreRate() {
        const pending = this.pendingRate
        if (!pending) return
        clearTimeout(pending.timeout)
        this.pendingRate = false
        this.log(`Going back to ${pending.previous} Hz.`)
        try {
            await this.api.applyDisplayLayout({ entries: pending.entries, persistent: true })
        } catch (e) {
            this.log("Couldn't restore the exact refresh rate.", e)
            try {
                await this.api.setRefreshRate({ source: pending.source, rate: pending.previous, persistent: true })
            } catch (e) {
                this.log("Couldn't restore the refresh rate.", e)
                this.error = true
            }
        }
        await this.update()
    }

    // Runs a change with the current displays, and shows its progress.
    // Resolves false if it failed.
    run(description, job) {
        return this.enqueue(async () => {
            this.log(`${description}...`)
            this.busy = true
            this.error = false
            this.notify()
            try {
                // Whoever changes something else hasn't answered the question,
                // maybe because the display is dark
                await this.restoreRate()
                await this.update()
                await job()
            } catch (e) {
                this.log(`${description} failed.`, e)
                this.error = true
            }
            this.busy = false
            this.notify()
            return !this.error
        })
    }

    isInUse(wanted, extend) {
        if (extend && hasDuplicates(this.displays)) return false
        const active = this.displays.filter(display => display.active).map(display => display.devicePath)
        return active.length === wanted.length && wanted.every(devicePath => active.includes(devicePath))
    }

    async apply(wanted, extend) {
        const plan = options => (() => ({ entries: planLayout(this.displays, wanted, this.saved, { separate: extend, ...options }), persistent: true }))
        const attempts = [
            ["saved modes", plan({})],
            // The saved modes may not suit a display that has changed since
            ["modes picked by Windows", plan({ useSavedModes: false })]
        ]
        if (wanted.length === this.displays.length) attempts.push(["the last extended layout", () => ({ extend: true })])

        let lastError
        for (const [name, getArgs] of attempts) {
            try {
                await this.api.applyDisplayLayout(getArgs())
                await this.update()
                // Windows can report success without using every display
                if (this.isInUse(wanted, extend)) {
                    this.log(`Display layout applied with ${name}.`)
                    return
                }
                lastError = new Error("Windows didn't use the requested displays.")
            } catch (e) {
                lastError = e
            }
            this.log(`Couldn't apply the display layout with ${name}.`, lastError)
        }
        throw lastError
    }
}

module.exports = DisplayControl
