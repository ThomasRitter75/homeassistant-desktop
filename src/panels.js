/**
 * Work area of a monitor on Linux (X11) with several monitors.
 *
 * X11 has only one work area for the whole desktop. If a monitor without a panel
 * reaches further down than the one with the panel, that work area includes the
 * panel, and Electron reports the full monitor as free. Panels also publish the
 * space they reserve in _NET_WM_STRUT_PARTIAL, which is read here with xprop.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { screen } from "electron";
import logger from "electron-log";

const execFileAsync = promisify(execFile);

// Size of the whole desktop in physical pixels, as [width, height].
let desktopSize = null;
// Reserved space of each panel: the twelve values of _NET_WM_STRUT_PARTIAL.
let struts = [];

/** Runs xprop for one property and returns its value as text ("" if it is not set). */
async function readProperty(args) {
    const { stdout } = await execFileAsync("xprop", args, { timeout: 2000 });
    return stdout.split(/ = |# /)[1] || "";
}

/**
 * Reads the space reserved by panels. Does nothing on other platforms and with a
 * single monitor, where Electron's work area is correct. Without xprop, Electron's
 * work area is used as before.
 *
 * @returns {Promise<boolean>} true if something has changed.
 */
export async function refreshPanels() {
    if (process.platform !== "linux") return false;

    const before = JSON.stringify([desktopSize, struts]);
    try {
        if (screen.getAllDisplays().length < 2) {
            struts = [];
        } else {
            const geometry = await readProperty(["-root", "_NET_DESKTOP_GEOMETRY"]);
            const windowIds = (await readProperty(["-root", "_NET_CLIENT_LIST"])).match(/0x[0-9a-f]+/g) || [];
            // A window can close between the two calls; it is simply left out.
            const values = await Promise.all(windowIds.map((id) =>
                readProperty(["-id", id, "_NET_WM_STRUT_PARTIAL"]).catch(() => "")));

            desktopSize = geometry.split(",").map(Number);
            struts = values
                .map((value) => value.split(",").map(Number))
                .filter((value) => value.length === 12 && value.every(Number.isFinite));
        }
    } catch (error) {
        logger.warn(`PANELS | Could not read the panels, using the default work area | ${error.message}`);
        struts = [];
    }
    return JSON.stringify([desktopSize, struts]) !== before;
}

/** @returns {boolean} true if refreshPanels() has found at least one panel. */
export function hasPanels() {
    return struts.length > 0;
}

/**
 * @param {Electron.Display} display The monitor.
 * @returns {Electron.Rectangle} Its work area without panels, in logical pixels.
 */
export function getWorkArea(display) {
    const { bounds, workArea, scaleFactor, nativeOrigin } = display;
    if (struts.length === 0 || !nativeOrigin) return workArea;

    // The monitor's edges in physical pixels, the unit of the struts.
    const left = nativeOrigin.x;
    const top = nativeOrigin.y;
    const right = left + bounds.width * scaleFactor;
    const bottom = top + bounds.height * scaleFactor;
    const free = { left, top, right, bottom };

    for (const strut of struts) {
        const [sLeft, sRight, sTop, sBottom, leftY1, leftY2, rightY1, rightY2, topX1, topX2, bottomX1, bottomX2] = strut;
        // Each strut is measured from the edge of the whole desktop, so it only
        // concerns this monitor if the panel's inner edge lies on it.
        const besideX = (from, to) => from < right - 2 && to > left + 2;
        const besideY = (from, to) => from < bottom - 2 && to > top + 2;
        const insideX = (x) => x > left && x < right;
        const insideY = (y) => y > top && y < bottom;

        const panelRight = desktopSize[0] - sRight;
        const panelBottom = desktopSize[1] - sBottom;

        if (sLeft && insideX(sLeft) && besideY(leftY1, leftY2)) free.left = Math.max(free.left, sLeft);
        if (sRight && insideX(panelRight) && besideY(rightY1, rightY2)) free.right = Math.min(free.right, panelRight);
        if (sTop && insideY(sTop) && besideX(topX1, topX2)) free.top = Math.max(free.top, sTop);
        if (sBottom && insideY(panelBottom) && besideX(bottomX1, bottomX2)) free.bottom = Math.min(free.bottom, panelBottom);
    }

    const x = Math.max(workArea.x, bounds.x + Math.ceil((free.left - left) / scaleFactor));
    const y = Math.max(workArea.y, bounds.y + Math.ceil((free.top - top) / scaleFactor));
    const x2 = Math.min(workArea.x + workArea.width, bounds.x + Math.floor((free.right - left) / scaleFactor));
    const y2 = Math.min(workArea.y + workArea.height, bounds.y + Math.floor((free.bottom - top) / scaleFactor));
    return { x, y, width: x2 - x, height: y2 - y };
}
