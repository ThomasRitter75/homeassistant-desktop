/**
 * Persistent settings, stored as JSON in the user data folder by electron-store
 * (config.json). Shared by all modules as a singleton.
 *
 * Keys that are set at runtime and have no default:
 * - currentInstance: index into allInstances of the active instance
 * - windowSize / windowSizeDetached: [width, height] for attached / detached mode
 * - windowPosition: last position [x, y] the user chose for the detached window
 * - windowPositionOnDisplay: {id, x, y}, the same position relative to its monitor
 * - windowPositionsByLayout: position [x, y] per monitor arrangement, see getLayoutKey() in src/display.js
 * - linuxTrayPosition: fallback tray corner on Linux ("top-left", "top-right", "bottom-left", "bottom-right")
 */
//const Store = require('electron-store');
import Store from 'electron-store';

const store = new Store({
  defaults: {
    autoUpdate: true,              // check GitHub for a newer release at startup
    automaticSwitching: true,      // switch to another saved instance when the current one is unreachable
    autoReconnect: true,           // retry the current instance after a connection loss
    detachedMode: false,           // free-floating window instead of one anchored to the tray
    disableHover: false,           // no longer read: the hover-to-show feature was removed
    disableFrame: true,            // frameless window
    stayOnTop: false,              // keep the window above other windows
    fullScreen: false,
    shortcutEnabled: true,         // global shortcut that shows / hides the window
    shortcutFullscreenEnabled: false, // global CommandOrControl+Alt+Return to toggle fullscreen
    userShortcut: "CommandOrControl+Alt+X",
    userTrayIcon: "IconWin.png",   // file name in src/assets
    forceScaling: false,           // no longer read: the scaling options were removed
    highDPIMode: false,            // no longer read: the scaling options were removed
    f5Refreshes: true,             // F5 reloads the page, bypassing the cache
    allInstances: [],              // URLs of all saved Home Assistant instances
  },
});

export default store;