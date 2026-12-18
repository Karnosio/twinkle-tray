import React, { useEffect, useState } from "react";
import getMonitorName from "../utils/BrightnessPanel/getMonitorName";

const isLastActive = (display, { displays }) => (
    display.active && displays.filter(other => other.active).length === 1
)

// The refresh rate, HDR, "Show only on this display" and the on/off switch. These
// change how Windows uses a display, unlike the DDC/CI power button.
export function DisplayControls({ display, displayStates, ratesOpen, onToggleRates, T }) {
    const { busy, pendingRate, displays } = displayStates
    const isLast = isLastActive(display, displayStates)
    const toggleTitle = T.t(isLast ? "PANEL_DISPLAY_LAST" : (display.active ? "PANEL_DISPLAY_DISCONNECT" : "PANEL_DISPLAY_CONNECT"))

    return (
        <div className="display-controls">
            {display.refreshRates.length > 1 ? (
                <button
                    type="button"
                    className="display-rate"
                    title={T.t("PANEL_REFRESH_RATE")}
                    aria-expanded={ratesOpen}
                    disabled={busy || !!pendingRate}
                    onClick={() => onToggleRates(display.key)}>
                    {T.t("PANEL_REFRESH_RATE_HZ", display.refreshRate)}
                </button>
            ) : null}
            {display.hdrSupported ? (
                <button
                    type="button"
                    className="display-hdr"
                    title={T.t(display.hdr ? "PANEL_HDR_TURN_OFF" : "PANEL_HDR_TURN_ON")}
                    aria-pressed={display.hdr}
                    disabled={busy || !!pendingRate}
                    onClick={() => window.ipc.send("set-hdr", { key: display.key, enabled: !display.hdr })}>
                    HDR
                </button>
            ) : null}
            {/* With one display there's nothing to turn off or switch to */}
            {isLast || displays.length < 2 ? null : (
                <button
                    type="button"
                    className="display-only"
                    title={T.t("PANEL_DISPLAY_SHOW_ONLY")}
                    aria-label={T.t("PANEL_DISPLAY_SHOW_ONLY")}
                    disabled={busy}
                    onClick={() => window.ipc.send("show-only-display", display.key)}>
                    <span className="icon">&#xEC77;</span>
                </button>
            )}
            {displays.length < 2 ? null : (
                <button
                    type="button"
                    role="switch"
                    className="display-toggle"
                    title={toggleTitle}
                    aria-label={toggleTitle}
                    aria-checked={display.active}
                    disabled={busy || isLast}
                    onClick={() => window.ipc.send("set-display-active", { key: display.key, active: !display.active })} />
            )}
        </div>
    )
}

function KeepRate({ rate, until, busy, T }) {
    const getSeconds = () => Math.max(0, Math.ceil((until - Date.now()) / 1000))
    const [seconds, setSeconds] = useState(getSeconds)
    useEffect(() => {
        const interval = setInterval(() => setSeconds(getSeconds()), 250)
        return () => clearInterval(interval)
    }, [until])

    return (
        <div className="rate-row">
            <div className="rate-question">{T.t("PANEL_REFRESH_RATE_QUESTION", rate)}</div>
            <button type="button" className="rate-keep" disabled={busy} onClick={() => window.ipc.send("confirm-refresh-rate")}>{T.t("PANEL_REFRESH_RATE_KEEP")}</button>
            <button type="button" className="rate-revert" disabled={busy} onClick={() => window.ipc.send("revert-refresh-rate")}>{T.t("PANEL_REFRESH_RATE_REVERT", seconds)}</button>
        </div>
    )
}

// Shown below a display: the refresh rates to choose from, or the question
// whether to keep the new one.
export function DisplayRates({ display, displayStates, ratesOpen, onToggleRates, T }) {
    const { busy, pendingRate } = displayStates
    if (pendingRate?.until && pendingRate.key === display.key) {
        return (<KeepRate rate={pendingRate.rate} until={pendingRate.until} busy={busy} T={T} />)
    }
    if (!ratesOpen || !display.active) return null

    return (
        <div className="rate-row">
            {display.refreshRates.map(rate => (
                <button
                    type="button"
                    key={rate}
                    aria-pressed={rate === display.refreshRate}
                    disabled={busy}
                    onClick={() => {
                        onToggleRates(display.key)
                        if (rate !== display.refreshRate) window.ipc.send("set-refresh-rate", { key: display.key, rate })
                    }}>
                    {rate}
                </button>
            ))}
        </div>
    )
}

// Displays without a brightness slider in the flyout, and what applies to all
// of them.
export function DisplayRows({ displays, displayStates, names, openRates, onToggleRates, T }) {
    const canExtend = displayStates.duplicated || displayStates.displays.some(display => !display.active)
    if (displays.length === 0 && !canExtend && !displayStates.error) return null

    return (
        <div className="display-rows">
            {displays.map(display => {
                const props = { display, displayStates, ratesOpen: openRates === display.key, onToggleRates, T }
                return (
                    <div className="display-row" data-active={display.active} key={display.key}>
                        <div className="name-row">
                            <div className="icon"><span>&#xE7F4;</span></div>
                            <div className="title">{getMonitorName(display, names) || T.t("GENERIC_DISPLAY_SINGLE")}</div>
                            <DisplayControls {...props} />
                        </div>
                        <DisplayRates {...props} />
                    </div>
                )
            })}
            {displayStates.error ? <div className="display-error">{T.t("PANEL_DISPLAY_FAILED")}</div> : null}
            {canExtend ? (
                <button type="button" className="display-extend" disabled={displayStates.busy} onClick={() => window.ipc.send("extend-displays")}>
                    {T.t("GENERIC_EXTEND_DISPLAYS")}
                </button>
            ) : null}
        </div>
    )
}
