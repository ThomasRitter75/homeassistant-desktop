/**
 * ipcMain handlers for the local pages in web/ and access to the page's login token.
 *
 * The handlers are registered when this module is imported (see app.js). The
 * renderer reaches them through the functions web/preload.cjs exposes as
 * window.electron.
 */
import { app, ipcMain } from "electron";
import Bonjour from "bonjour-service";
// mDNS client for discovering Home Assistant instances on the local network.
const bonjour = new Bonjour.Bonjour();
import config from '../config.js';
import logger from "electron-log";
import { currentInstance } from './instance.js';
import { getMainWindow, reinitMainWindow } from "./window.js";
import { initWebSocketHealth } from "./networking.js";

// Setup page: list instances found on the network that are not saved yet.
ipcMain.on("get-instances", async (event) => {
    const instances = await getBonjourResult(config.get("allInstances") || []);
    event.reply("receive-instances", instances);
});

// Setup page: with a URL, save it as a new instance (or select it, if already saved).
// Then reply with the current instance's URL, which the page navigates to.
ipcMain.on("get-ha-instance", (event, url) => {
    if (url) {
        addInstance(url);
    }

    if (currentInstance()) {
        event.reply("receive-ha-instance", currentInstance());
    }
});

// Error page: "Reconnect" button rebuilds the window and the websocket.
ipcMain.on("reconnect", async () => {
    await reinitMainWindow();
});

// Error and sleep page: "Restart" button restarts the whole app.
ipcMain.on("restart", () => {
    app.relaunch();
    app.exit();
});

// F5 in any page (sent by the preload script): reload bypassing the cache, if enabled.
ipcMain.on('reload-window', () => {
    const mainWindow = getMainWindow();
    if (mainWindow && config.get("f5Refreshes")) {
        mainWindow.webContents.reloadIgnoringCache();
    }
});

/**
 * Reads the access token that the Home Assistant frontend keeps in localStorage
 * ("hassTokens") of the page currently loaded in the main window.
 *
 * @param {number} maxRetries Read attempts before giving up.
 * @param {number} delayMs Pause between attempts.
 * @returns {Promise<{access_token: string, expires: number}|null>} Token and expiry
 *   time (ms since epoch), or null if none is found or the page cannot be read.
 */
export async function getCurrentToken(maxRetries = 3, delayMs = 500) {
    const mainWindow = getMainWindow();
    if (!mainWindow) return null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const tokens = await mainWindow.webContents.executeJavaScript(`
                (() => {
                    try {
                        const tokens = JSON.parse(localStorage.getItem("hassTokens"));
                        return tokens ? { access_token: tokens.access_token, expires: tokens.expires } : null;
                    } catch {
                        return null;
                    }
                })()
            `);

            if (tokens) {
                logger.info(`Token retrieved on attempt ${attempt}`);
                return tokens;
            }

            if (attempt < maxRetries) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        } catch (error) {
            logger.error(`TKNFET | could not fetch token from frontend | ${error}`);
            return null;
        }
    }
    logger.warn(`Token not available after ${maxRetries} attempts (${maxRetries * delayMs}ms)`);
    return null;
}

/**
 * Like getCurrentToken(), but keeps polling until the user has signed in to the
 * page or the time is up.
 *
 * @param {number} maxWaitMs Maximum wait, two minutes by default.
 * @param {number} pollIntervalMs Pause between reads.
 * @returns {Promise<{access_token: string, expires: number}|null>} Token, or null on timeout or error.
 */
export async function waitForToken(maxWaitMs = 120000, pollIntervalMs = 1000) {
    if (!getMainWindow()) return null;

    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitMs) {
        // The user can switch modes while signing in, which replaces the window.
        const mainWindow = getMainWindow();
        try {
            const tokens = await mainWindow.webContents.executeJavaScript(`
                (() => {
                    try {
                        const tokens = JSON.parse(localStorage.getItem("hassTokens"));
                        return tokens ? { access_token: tokens.access_token, expires: tokens.expires } : null;
                    } catch {
                        return null;
                    }
                })()
            `);

            if (tokens) {
                logger.info(`Token detected after ${Date.now() - startTime}ms`);
                return tokens;
            }

            await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
        } catch (error) {
            if (!mainWindow || mainWindow !== getMainWindow()) {
                await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
                continue;
            }
            logger.error(`TKNFET | error polling for frontend token | ${error}`);
            return null;
        }
    }

    logger.warn(`Authentication not completed within ${maxWaitMs}ms timeout`);
    return null;
}

/**
 * Searches the network via mDNS for 1.5 s for Home Assistant instances
 * (service type "home-assistant") and collects their advertised URLs.
 *
 * @param {string[]} instances Saved URLs, left out of the result.
 * @returns {Promise<string[]>} Newly found internal and external URLs.
 */
async function getBonjourResult(instances) {
    return new Promise((resolve) => {
        const foundInstances = [];

        bonjour.find({ type: "home-assistant" }, (instance) => {
            if (instance.txt.internal_url && instances.indexOf(instance.txt.internal_url) === -1) {
                foundInstances.push(instance.txt.internal_url);
            }
            if (instance.txt.external_url && instances.indexOf(instance.txt.external_url) === -1) {
                foundInstances.push(instance.txt.external_url);
            }
        });
        setTimeout(() => {
            resolve(foundInstances);
        }, 1500);
    });
}

/**
 * Makes a URL the current instance. A URL that is not saved yet is appended to
 * allInstances, and the websocket is started once the user has signed in.
 *
 * @param {string} url URL entered or picked on the setup page.
 */
function addInstance(url) {
    if (!config.has("allInstances")) {
        config.set("allInstances", []);
    }

    const instances = config.get("allInstances");

    if (instances.find((e) => e === url)) {
        currentInstance(url);

        return;
    }

    if (!instances.length) {
        config.set("disableHover", false);
    }

    instances.push(url);
    config.set("allInstances", instances);
    currentInstance(url);
    awaitTokenCreation(url);
}

/**
 * Waits up to two minutes for the first sign-in on a newly added instance, then
 * starts the websocket health check. Quits the app if nobody signs in in time.
 *
 * @param {string} url URL of the new instance.
 */
async function awaitTokenCreation(url) {
    logger.info(`Waiting for token creation at ${url}`);
    const token = await waitForToken(120000, 1000);

    if (token) {
        logger.info(`Authentication detected, starting websocket for ${url}...`);
        await initWebSocketHealth(url);
    } else {
        logger.error(`TKNFET | authentication timed out for ${url}`);
        logger.warn("Application will now exit");
        app.quit();
    }
}