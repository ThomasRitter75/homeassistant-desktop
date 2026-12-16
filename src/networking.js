/**
 * Network logic: update check, reachability probe and the websocket health check.
 *
 * The app keeps its own websocket to the Home Assistant API next to the web page.
 * It authenticates with the access token from the page and sends a ping every 30 s.
 * If the connection drops, times out or fails to authenticate, handleUnavailable()
 * shows the error page and, depending on the settings, retries the instance or
 * switches to another one.
 */
import { app, dialog, shell, net } from "electron";
import semver from "semver";
import logger from "electron-log";
import config from "../config.js";
import { currentInstance, checkForAvailableInstance } from "./instance.js";
import { getMainWindow, reinitMainWindow } from "./window.js";
import { showError } from "./display.js";
import { getCurrentToken, waitForToken } from "./ipc.js";

// True while retryAvailabilityCheck() runs; blocks further handleUnavailable() calls.
let retryingAvailability = false;
// The single active websocket, or null.
let wsConnection = null;
// Retry attempts after a connection loss, and the pause between them in ms.
const WS_MAX_RETRIES = 5;
const WS_RETRY_DELAY = 6000;
// Set by closeWebSocket() so onclose can tell a deliberate close from a dropped connection.
let wsClosedIntentional = false;
// Resolves the promise returned by closeWebSocket() once the socket has closed.
let wsClosedResolve = null;


/**
 * Compares the running version with the latest GitHub release and, if newer,
 * offers to open the release page in the browser. Errors are only logged.
 */
export async function checkForUpdates() {
    try {
        const apiResponse = await net.fetch("https://api.github.com/repos/DustyArmstrong/homeassistant-desktop/releases/latest");
        const apiData = await apiResponse.json();
        const latestVersion = apiData.tag_name;
        const currentVersion = app.getVersion();

        if (semver.gt(latestVersion, currentVersion)) {
            const versionMessage = await dialog.showMessageBox({
                type: "question",
                buttons: ["Download", "Not Now"],
                title: "Update Available",
                message: `A new version of Home Assistant Desktop is available (${currentVersion} --> ${latestVersion})`,
            });
            if (versionMessage.response === 0) {
                await shell.openExternal("https://github.com/DustyArmstrong/homeassistant-desktop/releases/latest");
            }
        }
    } catch (error) {
        logger.error(`UPDT | error getting updates | ${error}`);
    }
}

/**
 * Checks whether a Home Assistant instance answers, by requesting /auth/providers
 * (reachable without signing in).
 *
 * @param {string} instance URL of the instance; only its origin is used.
 * @param {number} timeoutMs Time after which the request counts as failed.
 * @returns {Promise<number>} HTTP status code of the response.
 * @throws {{message: string, code?: string, status?: number, url: string}} On network error or timeout.
 */
export async function getResponse(instance, timeoutMs = 8000) {
    const url = new URL(instance);
    const target = `${url.origin}/auth/providers`;

    try {
        const res = await Promise.race([
            net.fetch(target),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Request timed out")), timeoutMs)),
        ]);
        return res.status;
    } catch (error) {
        throw {
            message: error.message,
            code: error.code,
            status: error.response?.status,
            url: target,
        };
    }
}

// Values of WebSocket.readyState.
const WS_STATES = {
    CONNECTING: 0,
    OPEN: 1,
    CLOSING: 2,
    CLOSED: 3,
};

/** @returns {boolean} True if the websocket exists and is open. */
export function isWebSocketOpen() {
    return wsConnection !== null && wsConnection.readyState === WS_STATES.OPEN;
}

/**
 * Closes the websocket deliberately (code 4000), so onclose does not treat it as
 * a connection loss.
 *
 * @param {string} source Reason, written to the log.
 * @returns {Promise<void>} Resolves once the socket has closed, or at once if it was not open.
 */
export function closeWebSocket(source) {
    return new Promise((resolve) => {
        if (!isWebSocketOpen()) {
            resolve();
            return;
        }

        wsClosedResolve = resolve;
        wsClosedIntentional = true;
        wsConnection.close(4000);       
        logger.info(`CLSWSKT | websocket closed | ${source}`);
    });
}

/**
 * Opens the websocket to the instance's API and keeps it under watch.
 *
 * Flow:
 * 1. Read the access token from the page. Without one, wait up to two minutes
 *    for the user to sign in, then start again; if nobody signs in, quit the app.
 * 2. If the token has already expired, hand over to handleUnavailable(). With
 *    autoReconnect on, its retry loop rebuilds the window, and the reloaded page
 *    refreshes its token.
 * 3. Connect and send the token. auth_ok must arrive within 8 s.
 * 4. After auth_ok, send a ping every 30 s. If no message at all arrives for
 *    90 s (checked every 15 s), the connection counts as lost.
 *
 * Every error path ends in handleUnavailable().
 *
 * @param {string|URL} instance URL of the instance.
 * @returns {Promise<true|undefined>} Resolves with true after a successful authentication.
 */
export async function initWebSocketHealth(instance) {
    const url = new URL(instance);
    const wsUrl = `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}/api/websocket`;
    const accessToken = await getCurrentToken();

    // No usable token yet: the user has not signed in to the page.
    if (!accessToken?.expires) {
        const token = await waitForToken(120000, 1000);
        logger.warn("Waiting for authentication with instance...");
        if (token) { 
            logger.info(`Authentication detected, starting websocket for ${url}...`);
            await initWebSocketHealth(url);
            return;
        } else {
            logger.error(`TKNAUTH | authentication issue with ${url}. Please sign in to your Home Assistant instance.`);
            logger.warn("TKNAUTH | application will now exit...");
            if (isWebSocketOpen) {
                closeWebSocket("websocket couldn't authenticate");
            }
            app.quit();
        }
    }

    if (accessToken.expires && accessToken.expires < Date.now()) {
        logger.warn(`TKNAUTH | access token is stale (${new Date(accessToken.expires).toLocaleString()}), refreshing...`);
        handleUnavailable("WEBSKT | token expired");
        return;
    }

    // Per-connection state. Every incoming message counts as activity.
    let lastActivityTime = Date.now();
    let authTimeout = null;
    let heartbeatTimer = null;
    let pingTimer = null;
    // The Home Assistant websocket API requires a unique, increasing id per command.
    let msgId = 1;

    return new Promise((resolve, reject) => {
        try {
            wsConnection = new net.WebSocket(wsUrl);
            
            wsClosedIntentional = false;
            wsClosedResolve = null;

            wsConnection.onopen = () => {
                logger.info("Websocket connection established");
                lastActivityTime = Date.now();

                wsConnection.send(
                    JSON.stringify({
                        type: "auth",
                        access_token: accessToken.access_token,
                    }),
                );

                authTimeout = setTimeout(() => {
                    reject(new Error("Websocket auth timed out!"));
                    handleUnavailable("WEBSKT | websocket auth timed out!");
                }, 8000);
            };

            wsConnection.onmessage = (event) => {
                lastActivityTime = Date.now();
                const msg = JSON.parse(event.data);

                if (msg.type === "auth_ok") {
                    clearTimeout(authTimeout);
                    logger.info("Websocket authentication successful!");

                    heartbeatTimer = setInterval(() => {
                        if (Date.now() - lastActivityTime > 90000) {
                            logger.warn("That dang ol' pinger ain't ponged dang near 60 seconds!");
                            clearInterval(heartbeatTimer);
                            clearInterval(pingTimer);
                            heartbeatTimer = null;
                            pingTimer = null;
                            handleUnavailable("WEBSKT | connection timeout due to inactivity");
                        }
                    }, 15000);

                    pingTimer = setInterval(() => {
                        wsConnection.send(
                            JSON.stringify({
                                id: msgId++,
                                type: "ping",
                            }),
                        );
                    }, 30000);

                    resolve(true);
                }

                if (msg.type === "auth_invalid") {
                    clearTimeout(authTimeout);
                    clearInterval(heartbeatTimer);
                    clearInterval(pingTimer);
                    heartbeatTimer = null;
                    pingTimer = null;
                    authTimeout = null;
                    handleUnavailable("WEBSKT | authentication failed!");
                }
            };

            wsConnection.onerror = (error) => {
                clearTimeout(authTimeout);
                clearInterval(heartbeatTimer);
                clearInterval(pingTimer);
                heartbeatTimer = null;
                pingTimer = null;
                authTimeout = null;
                handleUnavailable(`WEBSKT | general error | ${error}`);
            };

            // A deliberate close (closeWebSocket) only resolves its promise. Any
            // other close counts as a connection loss.
            wsConnection.onclose = (event) => {
                clearTimeout(authTimeout);
                clearInterval(heartbeatTimer);
                clearInterval(pingTimer);
                heartbeatTimer = null;
                pingTimer = null;
                authTimeout = null;
                
                if (wsClosedIntentional) {
                    const savedResolve = wsClosedResolve;
                    wsClosedResolve = null;
                    wsClosedIntentional = false;
                    wsConnection = null;
                    savedResolve(); 
                    logger.info("Websocket connection closed gracefully");
                    return; 
                }

                handleUnavailable(`WEBSKT | websocket closed unexpectedly | Code: ${event.code}`);
                wsConnection = null;
            };
        } catch (error) {
            clearInterval(heartbeatTimer);
            clearInterval(pingTimer);
            heartbeatTimer = null;
            pingTimer = null;
            authTimeout = null;
            handleUnavailable(`WEBSKT | fatal error encountered | ${error}`);
        }
    });
}

/**
 * Central handler for a lost or failed connection to the instance.
 *
 * - Shows the error page, except for an expired token, where a reload is enough.
 * - Closes the websocket.
 * - On failed authentication, stops and asks the user to sign in again.
 * - Otherwise starts the retry loop (autoReconnect) and/or looks for another
 *   reachable instance (automaticSwitching).
 *
 * Does nothing while a retry loop is already running.
 *
 * @param {string} reason Log message; a few fixed values change the behaviour (see above).
 */
export function handleUnavailable(reason) {
    if (retryingAvailability) {
        return;
    }

    const mainWindow = getMainWindow();
    if (reason !== "WEBSKT | token expired") {
        logger.error(reason);
        if (mainWindow) {
            showError(true, mainWindow);
        } else {
            logger.warn("AVCHK | Window was not available to show an error");
        }
    }

    if (wsConnection) {
        closeWebSocket("instance became unavailable");
    }

    if (reason === "WEBSKT | authentication failed!") {
        if (mainWindow) {
            showError(true, mainWindow);
            mainWindow.webContents.send("retry-update", "Websocket authentication has failed, you may need to sign in again manually");
            return;
        } else {
            return;
        }

    }
    if (config.get("autoReconnect") === true) retryAvailabilityCheck();
    if (config.get("automaticSwitching")) checkForAvailableInstance();
}

/**
 * Probes the current instance up to WS_MAX_RETRIES + 1 times, WS_RETRY_DELAY ms
 * apart. As soon as it answers with 200, the main window is rebuilt, which also
 * starts a new websocket. Progress is shown on the error page.
 */
async function retryAvailabilityCheck() {
    if (retryingAvailability) return;
    retryingAvailability = true;

    try {
        const instance = currentInstance();
        let retryCount = 0;
        if (wsConnection) {
            closeWebSocket("retrying availability");
        }

        while (retryCount <= WS_MAX_RETRIES) {
            try {
                const statusCode = await getResponse(instance, 8000);
                if (statusCode === 200) {
                    logger.info("Connection re-established!");
                    sendToWindow("retry-success", "Instance alive, reconnecting...");
                    retryingAvailability = false;
                    await reinitMainWindow();
                    break;
                }
                throw new Error(`Status ${statusCode}`);
            } catch (error) {
                await handleRetryAttempt(retryCount, error.message);
                retryCount++;
            }
        }
    } finally {
        if (retryingAvailability) {
            retryingAvailability = false;
        }
    }
}

/** Sends a message to the page in the current window. The window can be replaced while retrying. */
function sendToWindow(channel, message) {
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, message);
    }
}

/**
 * Logs a failed attempt, updates the status line on the error page and waits
 * WS_RETRY_DELAY ms before the next attempt (not after the last one).
 */
async function handleRetryAttempt(retryCount, errorMessage) {
    logger.error(`RETRY | webSocket retry ${retryCount}/${WS_MAX_RETRIES} failed | ${errorMessage}`);

    if (retryCount === WS_MAX_RETRIES) {
        logger.error("RETRY | cannot automatically connect to instance");
        sendToWindow("retry-update", "Unable to connect to instance!");
    } else {
        sendToWindow("retry-update", `Trying to reconnect ${retryCount} of ${WS_MAX_RETRIES}`);
        await new Promise((retry) => setTimeout(retry, WS_RETRY_DELAY));
    }
}