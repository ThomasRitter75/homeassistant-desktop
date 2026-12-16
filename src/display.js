/**
 * What the window shows (error and sleep pages), and helpers for its size and
 * position on screen.
 */
import { screen } from "electron";
import logger from "electron-log";
import config from "../config.js";
import { currentInstance } from './instance.js';

const __dirname = import.meta.dirname;
const errorFile = `file://${__dirname}/../web/error.html`;
const sleepFile = `file://${__dirname}/../web/sleeping.html`;
const indexFile = `file://${__dirname}/../web/index.html`;

/**
 * Shows or leaves the error page.
 *
 * @param {boolean} isError true: show error.html (only if an instance is selected
 *   and the page is not already shown). false: leave error.html for index.html.
 * @param {Electron.BrowserWindow} winInstance The main window.
 */
export async function showError(isError, winInstance) {
    if (!winInstance) {
        logger.warn("SHOERR | No main window available");
        return;
    }
    if (!isError && winInstance.webContents.getURL().includes("error.html")) {
        await winInstance.loadURL(indexFile);
    }

    if (isError && currentInstance() && !winInstance.webContents.getURL().includes("error.html")) {
        await winInstance.loadURL(errorFile);
    }
}

/**
 * Shows or leaves the sleep page (shown while the computer sleeps).
 *
 * @param {boolean} isSleeping true: show sleeping.html; false: return to index.html.
 * @param {Electron.BrowserWindow} winInstance The main window.
 */
export async function showSleep(isSleeping, winInstance) {
    if (!winInstance) {
        logger.warn("SHOSLP | No main window available");
        return;
    }
    
    if (!isSleeping && winInstance.webContents.getURL().includes("sleeping.html")) {
        winInstance.loadURL(indexFile);
    }
    if (isSleeping && currentInstance() && !winInstance.webContents.getURL().includes("sleeping.html")) {
        winInstance.loadURL(sleepFile);
    }
}

/**
 * Checks whether enough of a window would be on a screen to see and grab it: at
 * least 50 px in both directions. The corner itself may lie slightly outside.
 *
 * @param {Electron.Rectangle} rect Window position and size.
 * @returns {boolean} true if the window would be reachable.
 */
export function isOnScreen({ x, y, width, height }) {
    const minVisible = 50;

    return screen.getAllDisplays().some(({ bounds }) => {
        const overlapX = Math.min(x + width, bounds.x + bounds.width) - Math.max(x, bounds.x);
        const overlapY = Math.min(y + height, bounds.y + bounds.height) - Math.max(y, bounds.y);
        return overlapX >= minVisible && overlapY >= minVisible;
    });
}

/**
 * Identifies the current monitor arrangement: which monitors are on, and where.
 *
 * @returns {string} Key for windowPositionsByLayout.
 */
export function getLayoutKey() {
    return screen.getAllDisplays()
        .map(({ id, bounds }) => `${id}@${bounds.x},${bounds.y},${bounds.width}x${bounds.height}`)
        .sort()
        .join("|");
}

/**
 * Finds the position for the detached window in the current monitor arrangement.
 * Absolute coordinates lose their meaning when monitors are rearranged or switched
 * off, so the first of these that is on a screen is used:
 * 1. the position the user last chose in exactly this arrangement,
 * 2. the same spot on the same monitor as in the last arrangement,
 * 3. the plain windowPosition, if it was saved by a version without 1. and 2.
 *
 * @param {number} width Window width.
 * @param {number} height Window height.
 * @returns {[number, number]|null} [x, y], or null if nothing fits.
 */
export function findSavedPosition(width, height) {
    const isUsable = (position) => Array.isArray(position)
        && Number.isFinite(position[0]) && Number.isFinite(position[1])
        && isOnScreen({ x: position[0], y: position[1], width, height });

    const inThisLayout = (config.get("windowPositionsByLayout") || {})[getLayoutKey()];
    if (isUsable(inThisLayout)) return inThisLayout;

    const onDisplay = config.get("windowPositionOnDisplay");
    if (onDisplay) {
        const display = screen.getAllDisplays().find(({ id }) => id === onDisplay.id);
        const position = display && [display.bounds.x + onDisplay.x, display.bounds.y + onDisplay.y];
        return isUsable(position) ? position : null;
    }

    const lastPosition = config.get("windowPosition");
    return isUsable(lastPosition) ? lastPosition : null;
}

/**
 * Saves the position of the detached window for the current monitor arrangement.
 *
 * @param {[number, number]} position [x, y].
 * @param {[number, number]} size [width, height], to find the monitor the window is on.
 */
export function savePosition([x, y], [width, height]) {
    const { id, bounds } = screen.getDisplayMatching({ x, y, width, height });

    config.set("windowPosition", [x, y]);
    config.set("windowPositionOnDisplay", { id, x: x - bounds.x, y: y - bounds.y });
    // Set as a whole object: electron-store would read dots in a key as a path.
    config.set("windowPositionsByLayout", { ...config.get("windowPositionsByLayout"), [getLayoutKey()]: [x, y] });
}

/**
 * Moves a new window to its saved position. If there is none, or it is invalid
 * or off every screen (e.g. after unplugging a monitor), the window is centred
 * on the primary display. Only the position is set, not the size.
 *
 * @param {Electron.BrowserWindow} winInstance The window.
 * @param {number} defaultWidth Width used to calculate the centred position.
 * @param {number} defaultHeight Height used to calculate the centred position.
 * @param {[number, number]} [savedPos] Saved [x, y].
 * @returns {{x: number, y: number}|undefined} The position the window was moved to.
 */
export function initWindowBounds(winInstance, defaultWidth = 420, defaultHeight = 460, savedPos) {
    if (!winInstance || winInstance.isDestroyed()) return;

    const primaryDisplay = screen.getPrimaryDisplay();
    const primaryWorkArea = primaryDisplay.workArea;

    const centerFallbackX = primaryWorkArea.x + Math.round((primaryWorkArea.width - defaultWidth) / 2);
    const centerFallbackY = primaryWorkArea.y + Math.round((primaryWorkArea.height - defaultHeight) / 2);

    let targetX = centerFallbackX;
    let targetY = centerFallbackY;

    if (Array.isArray(savedPos) && savedPos.length >= 2) {
        const [potentialX, potentialY] = savedPos;

        // Versions up to 1.7.2 could save [null, null]. Number(null) is 0, so the
        // values are checked without converting them.
        if (Number.isFinite(potentialX) && Number.isFinite(potentialY)) {
            if (isOnScreen({ x: potentialX, y: potentialY, width: defaultWidth, height: defaultHeight })) {
                targetX = potentialX;
                targetY = potentialY;
            } else {
                logger.warn(`WINIT | Saved position (${potentialX}, ${potentialY}) is off-screen. Resetting to primary display center...`);
            }
        } else {
            logger.warn("WINIT | Configured window position contains invalid numbers. Resetting to defaults...");
        }
    } else {
        logger.info("WINIT | No valid saved window position array provided. Centering window...");
    }

    const position = { x: Math.round(targetX), y: Math.round(targetY) };
    winInstance.setPosition(position.x, position.y);
    return position;
}

/**
 * Limits a window size to sensible values for the screen the window is on:
 * at least 300×460, at most maxWidthRatio / maxHeightRatio of the work area.
 * If the size had to change, it is applied to the window right away.
 *
 * @param {Electron.BrowserWindow} winInstance The window.
 * @param {number} maxWidthRatio Largest width as a share of the work area.
 * @param {number} maxHeightRatio Largest height as a share of the work area.
 * @param {number|null} proposedWidth Size to check; without both values the window's current size is used.
 * @param {number|null} proposedHeight See proposedWidth.
 * @returns {{width: number, height: number, clamped: boolean}} The allowed size and
 *   whether anything was changed.
 */
export function clampWinSize(winInstance, maxWidthRatio = 0.8, maxHeightRatio = 0.8, proposedWidth = null, proposedHeight = null) {
    let width, height;
    
    if (Number.isInteger(proposedWidth) && Number.isInteger(proposedHeight)) {
        width = proposedWidth;
        height = proposedHeight;
    } else {
        [width, height] = winInstance.getSize();
    }

    const bounds = winInstance.getBounds();
    const displayNearestWindow = screen.getDisplayMatching(bounds);
    const workArea = displayNearestWindow.workArea;

    // Fixed lower bounds and an absolute upper limit, regardless of screen size.
    const minAllowWidth = 300;
    const minAllowHeight = 460;
    const maxWidthCap = 4000;
    const maxHeightCap = 4000;

    const maxAllowWidth = Math.round(workArea.width * maxWidthRatio);
    const maxAllowHeight = Math.round(workArea.height * maxHeightRatio);

    let clamped = false;

    if (width < minAllowWidth) {
        logger.warn(`WINIT | Window width ${width} below floor ${minAllowWidth}, clamping.`);
        width = minAllowWidth;
        clamped = true;
    }  else if (width > maxAllowWidth) {
        logger.warn(`WINIT | Window width ${width} exceeds soft cap ${maxAllowWidth}, clamping.`);
        width = maxAllowWidth;
        clamped = true;
    }
    else if (width > maxWidthCap) {
        logger.error(`WINIT | FATAL | Window width ${width} exceeded ceiling ${maxWidthCap}, clamping.`);
        width = maxWidthCap;
        clamped = true;
    }

    if (height < minAllowHeight) {
        logger.warn(`WINIT | Window height ${height} below floor ${minAllowHeight}, clamping.`);
        height = minAllowHeight;
        clamped = true;
    }  else if (height > maxAllowHeight) {
        logger.warn(`WINIT | Window height ${height} exceeds soft cap ${maxAllowHeight}, clamping.`);
        height = maxAllowHeight;
        clamped = true;
    }
    else if (height > maxHeightCap) {
        logger.error(`WINIT | FATAL | Window height ${height} exceeded ceiling ${maxHeightCap}, clamping.`);
        height = maxHeightCap;
        clamped = true;
    }

    if (clamped) {
        winInstance.setSize(width, height);
        logger.info(`WINIT | Window size clamped to ${width}x${height} (Scale Factor: ${displayNearestWindow.scaleFactor})`);
    }

    return { width, height, clamped };
}


/**
 * Checks whether the window's current size is plausible (larger than 0, at most
 * 4000 px per side). Guards against corrupt saved values.
 *
 * @param {Electron.BrowserWindow} winInstance The window.
 * @returns {boolean} true if the size is fine.
 */
export function validateBounds(winInstance) {
    const size = winInstance.getSize();
    const [width, height] = size;

    if (width > 4000 || height > 4000) {
        logger.error(`WINIT | FATAL | Window size exceeds sensible boundaries, resetting...`);
        return false;
    }
    if (width <= 0 || height <= 0) {
        logger.error(`WINIT | FATAL | Window size is invalid ${width}x${height}!`);
        return false;
    }

    return true;
}