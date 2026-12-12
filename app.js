/**
 * Main process entry point of Home Assistant Desktop.
 *
 * Sets up process-wide error logging and Chromium switches, enforces a single
 * running instance, then creates the main window and tray once Electron is ready
 * and starts the websocket health check against the configured instance.
 *
 * Importing ./src/ipc.js registers the ipcMain handlers as a side effect.
 */
import { app, globalShortcut } from "electron";
import logger from "electron-log";
import config from "./config.js";
import "./src/ipc.js";
import { checkForUpdates, initWebSocketHealth, isWebSocketOpen } from "./src/networking.js";
import { getMenu, getMainTray } from "./src/menu.js";
import { registerKeyboardShortcut, unregisterKeyboardShortcut } from "./src/shortcuts.js";
import { currentInstance } from "./src/instance.js";
import { createMainWindow, toggleFullScreen, getMainWindow } from "./src/window.js";
import { checkAutoStart, setResumeHandledStatus, setSleepHandledStatus } from "./src/power.js";

// Log otherwise fatal errors instead of letting Electron show its error dialog.
// The process keeps running after an uncaught exception.
process.on("uncaughtException", (err) => {
    logger.error(`uncaughtException: ${err.stack}`);
});

process.on("unhandledRejection", (reason) => {
    logger.error(`unhandledRejection: ${reason}`);
});

// Cap Chromium's HTTP disk cache at 100 MiB (104857600 bytes).
app.commandLine.appendSwitch('disk-cache-size', '104857600');

logger.errorHandler.startCatching();
logger.info(`${app.name} started`);
logger.info(`Platform: ${process.platform} ${process.arch}`);

// On Linux, log the session type: Wayland does not allow apps to position their
// own windows, so the tray-anchored window cannot be placed there.
if (process.platform === "linux") {
    const isWayland = !!process.env.WAYLAND_DISPLAY;
    const desktopEnv = process.env.XDG_CURRENT_DESKTOP || 'unknown';
    
    logger.info(`Desktop: ${desktopEnv} | Session: ${isWayland ? 'Wayland' : 'X11'}`);
    
    if (isWayland) {
        logger.warn('ENV | Programmatic window positioning is unavailable on Wayland');
        logger.warn('ENV | Launch with --enable-features=UseOzonePlatform --ozone-platform=x11 for best performance');
    }
}

// The app lives in the menu bar on macOS, so it has no dock icon by default.
if (process.platform === "darwin") {
	app.dock.hide();
}

// Name of the .desktop entry, used by Linux desktops to match the window to its launcher.
if (process.platform === "linux") {
	app.setDesktopName("org.homeassistant.desktop");
}

// Fake browser `location` object for libraries that expect to run in a browser.
// It dates from the home-assistant-js-websocket client, which is no longer used.
if (typeof global.location === "undefined") {
	global.location = {
		href: "http://home-assistant-desktop",
		origin: "http://home-assistant-desktop",
		pathname: "/",
	};
}

// Only one instance may run. A second launch quits at once and brings the
// existing window to the front instead.
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
	app.quit();
} else {
	app.on("second-instance", (_event, _commandLine, _workingDirectory) => {
		const mainWindow = getMainWindow();
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.focus();
		}
	});
}

// Startup sequence once Electron is ready.
app.whenReady().then(async () => {
	// Read the current autostart state so the tray menu checkbox is correct.
	await checkAutoStart();
	setSleepHandledStatus(false);
	setResumeHandledStatus(false);

	// Without a saved instance the window is created with a taskbar entry,
	// so the user can find the setup page.
	await createMainWindow(!config.has("currentInstance"));
	// Short pause so the window and tray have settled before shortcuts are registered.
	await new Promise(resolve => setTimeout(resolve, 200));

	if (config.get("shortcutEnabled")) {
		registerKeyboardShortcut();
	}

	if (config.get("shortcutFullscreenEnabled")) {
		globalShortcut.register("CommandOrControl+Alt+Return", () => {
			toggleFullScreen();
		});
	}
	
	// "autoUpdate" also has a default in config.js, so this branch only matters for
	// stores that predate that default.
	if (!config.has("autoUpdate")) {
		config.set("autoUpdate", true);
	}

	// Only checks GitHub for a newer release and offers a download link; nothing is installed.
	if (config.get("autoUpdate") === true) {
		checkForUpdates();
	}

	// Many Linux tray implementations ignore click events and only show a context
	// menu, so the menu is attached to the tray once here. It is built at this
	// point, so its checkbox states reflect the settings at startup.
	if (process.platform === "linux") {
		const tray = getMainTray();
		tray.setContextMenu(getMenu());
	}

	// Start monitoring the saved instance. With no instance yet, the setup page
	// starts the websocket itself once the user has signed in (see ipc.js).
	if (!isWebSocketOpen()) {
		if (!config.has("currentInstance")) {
			logger.info("No instance has been added, waiting for authentication...");
		} else {
			logger.info("Initialized availability check");
			await initWebSocketHealth(currentInstance());
		}
	}

});

// Global shortcuts must be released before exit, or they stay blocked for other apps.
app.on("will-quit", () => {
	unregisterKeyboardShortcut();
});

// Electron quits by default when the last window closes. An empty handler keeps
// the app running in the tray instead.
app.on("window-all-closed", () => {
	// if (process.platform !== 'darwin') {
	//   app.quit();
	// }
});
