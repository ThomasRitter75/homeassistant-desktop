/**
 * Sleep, wake-up and shutdown of the computer, and starting the app at login.
 */
import { app, powerMonitor } from "electron";
import logger from "electron-log";
import AutoLaunch from "auto-launch";
import { isWebSocketOpen, closeWebSocket, getResponse, handleUnavailable } from "./networking.js";
import { currentInstance } from './instance.js';
import { reinitMainWindow, getMainWindow } from "./window.js";
import { showSleep } from './display.js';

// Cached autostart state for the tray menu checkbox; set by checkAutoStart().
let autostartEnabled = false;
// Some systems send suspend / resume more than once. These flags make sure
// each one is handled only once.
let sleepHandled = false;
let resumeHandled = false;
const autoLauncher = new AutoLaunch({ name: "Home Assistant Desktop" });

// Going to sleep: close the websocket and show the sleep page.
powerMonitor.on('suspend', () => {
    if (!sleepHandled) {
        logger.info("Home Assistant going to sleep.");
        if (isWebSocketOpen()) {
            closeWebSocket("machine going to sleep");
        }
        const mainWindow = getMainWindow();
        if (mainWindow) {
            showSleep(true, mainWindow);
        }
        sleepHandled = true;
    }
});

// Waking up: wait 2 s for the network, then probe the instance. If it answers,
// the window is rebuilt; if it answers with an error, it counts as unavailable.
// If it cannot be reached at all, the whole app restarts.
powerMonitor.on('resume', async () => {
    if (!resumeHandled) {
        resumeHandled = true;
        logger.info("Power state resumed, attempting to re-connect...");
        await new Promise(resolve => setTimeout(resolve, 2000));
        const instance = currentInstance();
        try {
            const statusCode = await getResponse(instance, 8000);
            if (statusCode === 200) {
                await reinitMainWindow();
            } else {
                handleUnavailable(`WAKE - Network unavailable: ${statusCode}`);
            }
        } catch (error) {
            logger.error(`WAKE | fatal error encountered | ${error.message}`);
            logger.warn("WAKE | application will now restart...");
            app.relaunch();
            app.exit(0);
        } finally {
            sleepHandled = false;
            resumeHandled = false;
        }
    }
});

// The system is shutting down (Linux and macOS): close the websocket and quit.
powerMonitor.on('shutdown', () => {
    logger.info("Shutdown initiated, quitting...");
    if (isWebSocketOpen()) {
        closeWebSocket("machine is shutting down");
    }
    app.quit();
});

// Getters and setters for the sleep / resume flags. app.js resets both at startup.
// The getters are not called anywhere at present.
export function sleepHandleStatus() {
    return sleepHandled;
}

export function resumeHandleStatus() {
    return resumeHandled;
}

export function setSleepHandledStatus(stateSetting) {
    if (stateSetting === true) {
        sleepHandled = true;
    }
    if (stateSetting === false) {
        sleepHandled = false;
    }
}

export function setResumeHandledStatus(stateSetting) {
    if (stateSetting === true) {
        resumeHandled = true;
    }
    if (stateSetting === false) {
        resumeHandled = false;
    }
}

/**
 * Reads from the system whether the app starts at login and caches the result.
 *
 * @returns {Promise<boolean>} true if autostart is on; false on error.
 */
export async function checkAutoStart() {
    try {
        autostartEnabled = await autoLauncher.isEnabled();
        return autostartEnabled;
    } catch (error) {
        logger.error(`AUTOST | startup check failed | ${error}`);
        autostartEnabled = false;
        return false;
    }
}

/** @returns {boolean} Autostart state as read by checkAutoStart(). */
export function getAutoStartStatus() {
    return autostartEnabled;
}

/**
 * Turns starting at login on or off in the system.
 *
 * @param {boolean} stateSetting true to turn it on.
 */
export async function modAutoLaunch(stateSetting) {
    if (stateSetting) {
        return await autoLauncher.enable();
    } else {
        return await autoLauncher.disable();
    }
}