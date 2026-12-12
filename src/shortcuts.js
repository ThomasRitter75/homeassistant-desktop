/**
 * Global keyboard shortcut that shows or hides the window, even when the app
 * is not focused.
 */
import { app, globalShortcut } from "electron";
import config from "../config.js";
import { getMainWindow, showWindow } from './window.js';

/** Registers the shortcut chosen in the settings (userShortcut) as a show / hide toggle. */
export function registerKeyboardShortcut() {
    globalShortcut.register(config.get("userShortcut"), () => {
        const mainWindow = getMainWindow();
        if (mainWindow.isVisible()) {
            mainWindow.hide();
            if (process.platform === "darwin") {
                app.dock.hide();
            }
        } else {
            showWindow();
        }
    });
}

/**
 * Removes the shortcut. This calls unregisterAll(), so it also removes the
 * fullscreen shortcut (CommandOrControl+Alt+Return).
 */
export function unregisterKeyboardShortcut() {
    globalShortcut.unregisterAll();
}