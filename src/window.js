/**
 * The main window: creation, event handlers, size and position, showing it and
 * rebuilding it.
 *
 * The window has two modes:
 * - attached (default): a small window anchored to the tray icon. It hides when
 *   it loses focus and is put back next to the tray whenever it moves or resizes.
 * - detached (detachedMode): an ordinary free-floating window whose size and
 *   position are saved.
 *
 * The window first loads web/index.html (the setup page). That page sends the
 * user straight on to the saved instance.
 */

import { shell, screen, BrowserWindow } from "electron";
import { join } from "node:path";
import logger from "electron-log";
import config from "../config.js";
import { forceQuitStatus } from "./menu.js";
import { isWebSocketOpen, initWebSocketHealth, closeWebSocket } from "./networking.js";
import { changePosition, createTray } from "./menu.js";
import { showError, initWindowBounds, findSavedPosition, savePosition, getLayoutKey, clampWinSize, validateBounds } from "./display.js";
import { currentInstance } from "./instance.js";
import { refreshPanels, hasPanels } from "./panels.js";

// True while did-fail-load is reloading the page, so failures are not handled twice.
let winIsReloading = false;
// True once index.html has loaded at least once; until then did-fail-load is ignored.
let mainWindowLoaded = false;
// Guards showWindow() against re-entry.
let isShowing = false;
let mainWindow;
// True while the app itself changes size or position. The resize and move
// handlers skip their work then, to avoid loops.
let isAdjustingBounds = false;
// True once createMainWindow() has finished; showWindow() waits for it.
let isFullyInitialized = false;
// Guards createMainWindow() and reinitMainWindow() against running twice at once.
let isInitializing = false;
// showWindow() retries every 100 ms until the window is ready, at most MAX_SHOW_RETRIES times.
let showWindowRetries = 0;
const MAX_SHOW_RETRIES = 10;
// Time of the last changePosition() call, used to throttle repositioning.
let lastPositionChangeTime = 0;
// Debounce timer for handling a resize or move on Linux, see handleBoundsChange().
let boundsTimeout = null;
// [x, y] where the app or the window manager put the window because the saved
// position was not available. It is not the user's choice, so it is never saved.
let fallbackPosition = null;
// [x, y] where the attached window was after the last move (Linux), see handleBoundsChange().
let lastAttachedPosition = null;
// Runs while the screen layout changes (Linux); size and position changes are ignored then.
let displayChangeTimeout = null;
// Monitor arrangement the window was last placed for, see getLayoutKey().
let placedLayout = null;
// Size to fall back on when validateBounds() rejects the window size. Read once at module load.
const defaultSize = config.get("windowSize") || [420, 460];

const __dirname = import.meta.dirname;
const indexFile = `file://${__dirname}/../web/index.html`;

/** True if two [x, y] positions are equal, apart from rounding under fractional scaling. */
function isSamePosition(a, b) {
	return Array.isArray(a) && Array.isArray(b) && Math.abs(a[0] - b[0]) <= 1 && Math.abs(a[1] - b[1]) <= 1;
}

/**
 * Saves the size for the current mode after a resize on Linux.
 *
 * With fractional scaling, a size that was set comes back 1 or 2 px larger. Saving
 * and setting that value again would make the window grow step by step. A
 * difference of up to 3 px is therefore treated as rounding, not as a resize.
 *
 * @returns {boolean} true if the size was new and has been saved.
 */
function saveSize() {
	const key = config.get("detachedMode") ? "windowSizeDetached" : "windowSize";
	const size = mainWindow.getSize();
	const savedSize = config.get(key);

	if (Array.isArray(savedSize) && Math.abs(size[0] - savedSize[0]) <= 3 && Math.abs(size[1] - savedSize[1]) <= 3) {
		return false;
	}
	config.set(key, size);
	logger.info("Window size saved successfully!");
	return true;
}

/** Saves the position of the detached window, unless it is unchanged or a fallback. */
function saveDetachedPosition() {
	const position = mainWindow.getPosition();
	const size = mainWindow.getSize();
	if (isSamePosition(position, findSavedPosition(...size)) || isSamePosition(position, fallbackPosition)) {
		return;
	}
	fallbackPosition = null;
	savePosition(position, size);
}

/**
 * Linux: called on every resize and move event. Once the window has been still for
 * 300 ms, its size is saved. The detached window's position is saved too; the
 * attached window goes back next to the tray.
 *
 * The delay also skips the wrong position that the window manager briefly reports
 * while a window is being shown.
 */
function handleBoundsChange() {
	if (displayChangeTimeout) {
		return;
	}
	clearTimeout(boundsTimeout);
	boundsTimeout = setTimeout(() => {
		boundsTimeout = null;
		if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFullScreen()) {
			return;
		}
		// The window manager can move the window before Electron reports the new
		// monitor arrangement. That move is not the user's choice.
		if (getLayoutKey() !== placedLayout) {
			handleDisplayChange();
			return;
		}
		const isResized = saveSize();

		if (config.get("detachedMode")) {
			saveDetachedPosition();
			return;
		}
		// The same position twice means the window manager does not allow the one
		// next to the tray; trying again would loop.
		const position = mainWindow.getPosition();
		if (isResized || !isSamePosition(position, lastAttachedPosition)) {
			lastAttachedPosition = position;
			changePosition();
		}
	}, 300);
}

/**
 * Keeps the saved position when screens come and go (Linux). Locking the screen can
 * switch monitors off, and after a reboot some appear only once the app is running.
 * The window manager then moves the window, which must not be saved as the user's
 * choice. Two seconds after the last change the window goes to the position that
 * findSavedPosition() has for the new arrangement, if any.
 */
function handleDisplayChange() {
	clearTimeout(boundsTimeout);
	boundsTimeout = null;
	clearTimeout(displayChangeTimeout);

	displayChangeTimeout = setTimeout(async () => {
		await refreshPanels();
		displayChangeTimeout = null;
		placedLayout = getLayoutKey();
		if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFullScreen()) {
			return;
		}
		if (!config.get("detachedMode")) {
			changePosition();
			return;
		}

		const current = mainWindow.getPosition();
		const [width, height] = config.get("windowSizeDetached") || mainWindow.getSize();
		const savedPosition = findSavedPosition(width, height);
		if (!savedPosition) {
			fallbackPosition = current;
			logger.info(`DISPLAY | No saved position for this monitor arrangement | x=${current[0]}, y=${current[1]}`);
			return;
		}
		fallbackPosition = null;
		savePosition(savedPosition, [width, height]);
		if (!isSamePosition(savedPosition, current)) {
			const [x, y] = savedPosition;
			mainWindow.setBounds({ x, y, width, height });
			logger.info(`DISPLAY | Window moved to its saved position | x=${x}, y=${y}`);
		}
	}, 2000);
}

/**
 * Attaches all event handlers to a newly created main window.
 *
 * @param {BrowserWindow} mainWindow The new window.
 * @returns {(attempt?: number, maxAttempts?: number) => Promise<boolean>} Function that
 *   loads index.html with up to five attempts; createMainWindow() calls it last.
 */
export function registerWindowListeners(mainWindow) {
	let readyToShowHandled = false;

	mainWindow.on("ready-to-show", () => {
		if (readyToShowHandled) {
			return;
		}
		readyToShowHandled = true;

		setTimeout(() => {
			isAdjustingBounds = true;
			try {
				const bounds = mainWindow.getBounds();
				logger.info(`Window initialized | x=${bounds.x}, y=${bounds.y}, w=${bounds.width}, h=${bounds.height}`);
			} catch (error) {
				logger.error(`WINIT | Window could not be initialized | ${error}`);
			} finally {
				isAdjustingBounds = false;
			}
		}, 10);
	});

	// Loads index.html; on failure waits 100 ms × attempt and tries again.
	// After the last attempt the error page is shown.
	const tryLoadURL = async (attempt = 1, maxAttempts = 5) => {
		try {
			logger.info("Loading index...", attempt);
			await mainWindow.loadURL(indexFile);
			mainWindowLoaded = true;
			return true;
		} catch (error) {
			logger.error(`MAINWIN | failed to load on attempt ${attempt} | ${error}`);
			if (attempt < maxAttempts) {
				await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
				return tryLoadURL(attempt + 1, maxAttempts);
			}
			logger.error("MAINWIN | unable to load URL, cannot resolve network");
			showError(true, mainWindow);
			return false;
		}
	};

	// A page failed to load after the first successful start: go back to index.html.
	mainWindow.webContents.on("did-fail-load", async (e, errorCode, validatedURL, errorCodeDescription) => {
		logger.error(`WEBCONT | URL: ${validatedURL} | Code: ${errorCode} | Desc: ${errorCodeDescription}`);
		if (!mainWindowLoaded || winIsReloading) {
			logger.warn("WEBCONT | Window is currently loading...");
			return;
		}
		winIsReloading = true;
		try {
			await tryLoadURL(1);
		} catch (error) {
			logger.error(`WEBCONT | webcontents failed to load | ${error}`);
			showError(true, mainWindow);
		} finally {
			winIsReloading = false;
		}
	});

	// The renderer crashed or was killed: reload the page.
	mainWindow.webContents.on("render-process-gone", (_event, detailed) => {
		logger.error("RENDR | " + detailed.reason);
		const RELOAD_REASONS = new Set(["crashed", "abnormal-exit", "oom", "launch-failed"]);
		if (RELOAD_REASONS.has(detailed.reason)) {
			try {
				mainWindow.webContents.reload();
				logger.info("Renderer rebooted successfully!");
			} catch (error) {
				logger.error(`RENDR | renderer process failed | ${error}`);
				showError(true, mainWindow);
			}
		}
	});

	// Links that would open a new window (target="_blank", window.open) go to the
	// system's default handler instead; no Electron window is opened.
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		shell.openExternal(url);
		return { action: "deny" };
	});

	// After every page load: hide scrollbars and disable text selection, so the
	// page feels like an app. On macOS in detached mode, the whole page becomes a
	// drag handle, since the window has no frame there.
	mainWindow.webContents.on("did-finish-load", async function () {
		await mainWindow.webContents.insertCSS("::-webkit-scrollbar { display: none; } body { -webkit-user-select: none; }");

		if (config.get("detachedMode") && process.platform === "darwin") {
			await mainWindow.webContents.insertCSS("body { -webkit-app-region: drag; }");
		}
	});

	// Fires continuously while the user resizes. A size outside sensible bounds is
	// reset. On Linux, where "resized" is not reliable, handleBoundsChange() does
	// the rest. On the other platforms the attached window is put back next to the
	// tray, at most every 200 ms.
	mainWindow.on("resize", (_event) => {
		if (isAdjustingBounds || mainWindow.isFullScreen()) {
			return;
		}

		if (!validateBounds(mainWindow)) {
			resetToDefaultBounds();
			return;
		}

		if (process.platform === "linux") {
			handleBoundsChange();
			return;
		}

		if (!config.get("detachedMode")) {
			const currentSize = mainWindow.getSize();
			const now = Date.now();
			if (now - lastPositionChangeTime > 200) {
				lastPositionChangeTime = now;
				changePosition(currentSize[0], currentSize[1]);
			}
		}
	});

	// Linux only, where "moved" is not reliable.
	mainWindow.on("move", () => {
		if (process.platform === "linux" && !isAdjustingBounds) {
			handleBoundsChange();
		}
	});

	// Fires once when the user has finished resizing (Windows and macOS): save the
	// size for the current mode and, in attached mode, put the window back next to the tray.
	mainWindow.on("resized", () => {
		if (isAdjustingBounds || mainWindow.isFullScreen()) {
			return;
		}

		const finalSize = mainWindow.getSize();

		if (config.get("detachedMode")) {
			config.set("windowSizeDetached", finalSize);
		} else {
			config.set("windowSize", finalSize);
			isAdjustingBounds = true; 
			try {
				changePosition(finalSize[0], finalSize[1]);
			} catch (error) {
				logger.error(`WINSIZE | Error saving window configuration | ${error}`);
			} finally {
				isAdjustingBounds = false;
			}
		}
		logger.info("Window size saved!");
	});

	// Fires once when the user has finished moving the window (Windows and macOS).
	// Detached mode saves the position; attached mode snaps back next to the tray.
	mainWindow.on("moved", () => {
		if (isAdjustingBounds) {
			return; 
		}

		const currentSize = mainWindow.getSize();

		if (config.get("detachedMode")) {
			savePosition(mainWindow.getPosition(), mainWindow.getSize());
		} else {
			isAdjustingBounds = true;
			try {
				changePosition(currentSize[0], currentSize[1]);
			} catch (error) {
				logger.error(`WINSIZE | Error saving window configuration | ${error}`);
			} finally {
				isAdjustingBounds = false;
			}
		}
		logger.info("Window size saved!");
	});

	// Resets the window to defaultSize after validateBounds() rejected its size.
	function resetToDefaultBounds() {
		isAdjustingBounds = true;
		try {
			mainWindow.setSize(defaultSize[0], defaultSize[1]);
			logger.error("WINSIZE | Corrupt window size reset to defaults");
		} catch (error) {
			logger.error(`WINSIZE | Window size error | ${error}`);
		} finally {
			isAdjustingBounds = false;
		}
	}

	// Closing only hides the window; the app keeps running in the tray. The window
	// really closes only when the user chooses "Quit" in the tray menu.
	mainWindow.on("close", (event) => {
		if (boundsTimeout) {
			clearTimeout(boundsTimeout);
			boundsTimeout = null;
		}
		if (!forceQuitStatus()) {
			mainWindow.hide();
			event.preventDefault();
		}
	});

	// Attached mode behaves like a tray popup: it hides when it loses focus,
	// unless "Stay on Top" is on.
	mainWindow.on("blur", () => {
		if (!config.get("detachedMode") && !mainWindow.isAlwaysOnTop()) {
			mainWindow.hide();
		}
	});

	return tryLoadURL;
}

/**
 * Creates the main window in place of an existing one, restores the saved size and
 * position, loads index.html and creates the tray icon if it does not exist yet.
 *
 * The window starts hidden; showWindow() makes it visible.
 *
 * @param {boolean} show If true, the window gets a taskbar entry (skipTaskbar is off).
 * @returns {Promise<BrowserWindow|undefined>} The window, or undefined on error.
 *   If creation is already running, the existing window is returned.
 */
export async function createMainWindow(show = false) {
	if (isInitializing) {
		logger.warn("MAINWIN | Window is already initializing, skipping...");
		return mainWindow;
	}
	isInitializing = true;

	try {
		const savedSize = config.get("windowSize");
		const savedDetachedSize = config.get("windowSizeDetached");
		const detachedMode = config.get("detachedMode");
		const initialWidth = detachedMode && savedDetachedSize ? savedDetachedSize[0] : (savedSize ? savedSize[0] : 420);
		const initialHeight = detachedMode && savedDetachedSize ? savedDetachedSize[1] : (savedSize ? savedSize[1] : 460);
		const savedPos = findSavedPosition(initialWidth, initialHeight);
		placedLayout = getLayoutKey();
		// The position may come from another arrangement: save it for this one, too.
		if (detachedMode && savedPos) {
			savePosition(savedPos, [initialWidth, initialHeight]);
		}

		// Only one window may exist. A window that is merely hidden would keep its
		// page, and with it the connection to Home Assistant, running.
		if (mainWindow && !mainWindow.isDestroyed()) {
			clearTimeout(boundsTimeout);
			boundsTimeout = null;
			mainWindow.destroy();
		}

		logger.info("Loading main window...");
		mainWindow = new BrowserWindow({
			width: 420,
			height: 460,
			minWidth: 300,
			minHeight: 460,
			show: false,
			skipTaskbar: !show,
			autoHideMenuBar: true,
			frame: !config.get("disableFrame") && process.platform !== "darwin",
			useContentSize: true,
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				preload: join(__dirname, "../web", "preload.cjs"),
			},
		});

		// The window is created at 420×460 and only then moved to the saved position
		// (or centred) and resized to the saved size below.
		const position = initWindowBounds(mainWindow, initialWidth, initialHeight, savedPos);
		fallbackPosition = isSamePosition([position.x, position.y], savedPos) ? null : [position.x, position.y];
		mainWindowLoaded = false;

		if (process.platform === "linux" && screen.listenerCount("display-added", handleDisplayChange) === 0) {
			screen.on("display-added", handleDisplayChange);
			screen.on("display-removed", handleDisplayChange);
			screen.on("display-metrics-changed", handleDisplayChange);
		}

		const tryLoadURL = registerWindowListeners(mainWindow);

		mainWindow.setAlwaysOnTop(!!config.get("stayOnTop"));
		toggleFullScreen(!!config.get("fullScreen"));

		// Restore the saved size for the current mode, limited to 80 % of the screen.
		// On the first start of a mode, the current values are saved as the starting point.
		isAdjustingBounds = true;
		try {
			if (config.get("detachedMode")) {
				if (config.has("windowPosition") && config.has("windowSizeDetached")) {
					const [width, height] = config.get("windowSizeDetached");
					const clamped = clampWinSize(mainWindow, 0.8, 0.8, width, height);
					const { width: finalWidth, height: finalHeight } = clamped;
					// Only the size is limited; the window stays where initWindowBounds() put it.
					mainWindow.setBounds({ ...position, width: finalWidth, height: finalHeight });
					if (clamped.clamped) {
						logger.warn(`WINSIZE | Detached size clamped | ${finalWidth}x${finalHeight}`);
						config.set("windowSizeDetached", [finalWidth, finalHeight]);
					}
				} else {
					if (!config.has("windowPosition")) {
						savePosition(mainWindow.getPosition(), mainWindow.getSize());
					}
					config.set("windowSizeDetached", mainWindow.getSize());
					logger.info("Window initialized with detached mode defaults");
				}
			} else if (config.has("windowSize")) {
				const [width, height] = config.get("windowSize");
				const clamped = clampWinSize(mainWindow, 0.8, 0.8, width, height);
				const { width: finalWidth, height: finalHeight } = clamped;
				mainWindow.setSize(finalWidth, finalHeight);
				if (clamped.clamped) {
					logger.warn(`WINSIZE | Bounds clamped | ${finalWidth}x${finalHeight}`);
					config.set("windowSize", [finalWidth, finalHeight]);
					mainWindow.setSize(finalWidth, finalHeight);
				}
			} else {
				config.set("windowSize", mainWindow.getSize());
				logger.info("Window initialized with default size");
			}
		} catch (error) {
			logger.error(`WINIT | Window size calculations failed | ${error}`);
		} finally {
			isAdjustingBounds = false;
		}

		await tryLoadURL();

		createTray();

		await refreshPanels();

		isFullyInitialized = true;
		return mainWindow;

	} catch (error) {
		logger.error(`MAINWIN | Error initializing window | ${error}`);
	} finally {
		isInitializing = false;
	}
}

/**
 * Rebuilds the main window from scratch: closes the websocket, destroys the old
 * window, creates a new one, waits for the page to load and starts the websocket
 * health check again. Used after a reconnect and after waking from sleep.
 */
export async function reinitMainWindow() {
	if (isInitializing) {
		logger.warn("REINIT | Main window is already re-initializing, skipping...");
		return;
	}
	logger.info("Re-initialized main window");
	if (isWebSocketOpen()) {
		logger.warn("Closing stale websocket...");
		await closeWebSocket("reinitMainWindow");
	}
	mainWindow.destroy();
	mainWindow = null;
	await new Promise(resolve => setTimeout(resolve, 500));
	await createMainWindow(!config.has("currentInstance"));

	// createMainWindow() has loaded index.html, which then navigates to the
	// instance. Wait for that second load, so the token can be read from the page.
	await new Promise((resolve) => {
		mainWindow.webContents.once("did-finish-load", resolve);
	});

	await new Promise(resolve => setTimeout(resolve, 500));
	logger.info("Re-initialized availability check");
	await initWebSocketHealth(currentInstance());
}

/**
 * Shows the main window and gives it focus. In attached mode it is first put
 * next to the tray icon.
 *
 * If the window is not ready yet, the call is retried every 100 ms, at most
 * MAX_SHOW_RETRIES times.
 */
export function showWindow() {
	if (!isFullyInitialized) {
		if (showWindowRetries >= MAX_SHOW_RETRIES) {
			logger.error("SHWIN | Max retries exceeded, giving up on show");
			showWindowRetries = 0;
			return;
		}
		showWindowRetries++;
		logger.warn(`SHWIN | Window not yet initialized, retrying (${showWindowRetries}/${MAX_SHOW_RETRIES})...`);
		setTimeout(showWindow, 100);
		return;
	}
	showWindowRetries = 0;
	if (!mainWindow || mainWindow.isDestroyed()) {
		logger.error("SHWIN | Attempted to show window, but no main window was available");
		return;
	}
	if (isShowing) {
		return;
	}
	isShowing = true;

	isAdjustingBounds = true;
	try {
		if (!config.get("detachedMode")) {
			const now = Date.now();
			if (now - lastPositionChangeTime > 200) {
				lastPositionChangeTime = now;
				changePosition();
			}
			// At login the panel can start later than this app.
			if (!hasPanels()) {
				refreshPanels().then((isChanged) => {
					if (isChanged && !config.get("detachedMode")) changePosition();
				});
			}
		}

		if (mainWindow.isMinimized()) {
			mainWindow.restore();
		}

		// On macOS the window must be visible on all spaces for a moment, so it
		// opens on the current space (also over fullscreen apps) instead of jumping
		// to the space it was last on.
		if (process.platform === "darwin") {
			mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
		}

		if (!mainWindow || mainWindow.isDestroyed()) {
			logger.error("SHWIN | Window destroyed during show");
			return;
		}

		mainWindow.show();

		if (process.platform === "win32") {
			mainWindow.focus();
		} else if (process.platform === "darwin") {
			mainWindow.focus();
			mainWindow.setVisibleOnAllWorkspaces(false);
		} else {
			mainWindow.setFocusable(true);
			mainWindow.focus();
		}

		// Only the detached window appears in the taskbar.
		mainWindow.setSkipTaskbar(!config.get("detachedMode"));
	} catch (error) {
		logger.error(`SHWIN | Error attempting to show window | ${error}`);
	} finally {
		isAdjustingBounds = false;
		isShowing = false;
	}
}

/**
 * Switches fullscreen on or off and saves the choice. In fullscreen the window
 * stays on top; afterwards the "Stay on Top" setting applies again.
 *
 * @param {boolean} mode Target state; toggles the current state if omitted.
 */
export function toggleFullScreen(mode = !mainWindow.isFullScreen()) {
	config.set("fullScreen", mode);
	mainWindow.setFullScreen(mode);

	if (mode) {
		mainWindow.setAlwaysOnTop(true);
	} else {
		mainWindow.setAlwaysOnTop(config.get("stayOnTop"));
	}
}

/** @returns {BrowserWindow|null|undefined} The current main window; may be destroyed or not yet created. */
export function getMainWindow() {
	return mainWindow;
}