/**
 * Selecting the current Home Assistant instance, and switching to another
 * reachable one when the current instance fails.
 */
import Bonjour from "bonjour-service";
// Separate mDNS client from the one in ipc.js.
const bonjour = new Bonjour.Bonjour();
import config from "../config.js";
import { getResponse } from "./networking.js";

/**
 * Looks for another reachable instance when more than one is saved.
 *
 * Two searches run side by side:
 * - mDNS: a saved instance that advertises itself on the network becomes current.
 * - In order: each saved instance is probed, and the first that answers with 200
 *   becomes current.
 *
 * Only the setting changes; the window is not reloaded here.
 */
export async function checkForAvailableInstance() {
    const instances = config.get("allInstances");

    if (instances?.length > 1) {
        bonjour.find({ type: "home-assistant" }, (instance) => {
            if (instance.txt.internal_url && instances.indexOf(instance.txt.internal_url) !== -1) {
                return currentInstance(instance.txt.internal_url);
            }

            if (instance.txt.external_url && instances.indexOf(instance.txt.external_url) !== -1) {
                return currentInstance(instance.txt.external_url);
            }
        });
        let found;
        for (const instance of instances.filter((e) => e.url !== currentInstance())) {
            const statusCode = await getResponse(instance, 8000);
            if (statusCode === 200) {
                found = instance;
            }
            if (found) {
                currentInstance(found);
                break;
            }
        }
    }
}

/**
 * Getter and setter for the current instance. The setting stores the index into
 * allInstances, not the URL itself.
 *
 * @param {string|null} url If given, make this URL current. It must be in allInstances.
 * @returns {string|false} URL of the current instance, or false if none is selected.
 */
export function currentInstance(url = null) {
    if (url) {
        config.set("currentInstance", config.get("allInstances").indexOf(url));
    }

    if (config.has("currentInstance")) {
        return config.get("allInstances")[config.get("currentInstance")];
    }

    return false;
}
