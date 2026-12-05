import Actions from "@cocreate/actions";
import Observer from "@cocreate/observer";
import Config from "@cocreate/config";
import { render } from "@cocreate/render";
import { initSessionCookie, setSessionCookie } from "./sessionCookie.js";

const successMessages = {
    signOut: "Successfully logged out"
};

let initialized = false;
let checkSessionTimeout;

export async function signOut(action) {
    if (window.CoCreate?.socket?.send) {
        try {
            await window.CoCreate.socket.send({
                execute: "signOut",
                userId: Config.get("userId"),
                clientId: window.CoCreate.socket.clientId,
                token: Config.get("token")
            });
        } catch (error) {
            console.warn("[@cocreate/users] Server sign-out failed", error);
        }
    }
    Config.delete("userId");
    Config.delete("token");
    setSessionCookie(null);

    if (window.CoCreate?.socket) {
        window.CoCreate.socket.userId = null;
        if (window.CoCreate.socket.token) window.CoCreate.socket.token = null;
    }

    finishAction(action, {
        success: true,
        message: "Successfully logged out"
    });
}

export function updateUserStatus(data) {
    if (
        data.userId === window.CoCreate.socket.userId &&
        (data.userStatus === "online" || data.userStatus === "idle")
    ) {
        const token = Config.get("token");
        if (token) setSessionCookie(token);
    }
    redirect(data);

    if (data.userId) {
        let statusEls;
        if (data.userId === window.CoCreate.socket.userId) {
            statusEls = document.querySelectorAll(
                `[user-status][object='${data.userId}'], [user-status][object='$userId']`
            );
        } else {
            statusEls = document.querySelectorAll(
                `[user-status][object='${data.userId}']`
            );
        }

        statusEls.forEach((element) => {
            element.setAttribute("user-status", data.userStatus);
        });
    }
}

export function redirect(data) {
    const userStatus = data.userStatus;

    if (
        (data.userId && data.userId !== window.CoCreate.socket.userId) ||
        (data.clientId && data.clientId !== window.CoCreate.socket.clientId)
    ) {
        return;
    }

    let redirectTag;
    if (userStatus == "online" || userStatus == "idle") {
        redirectTag = document.querySelector('[session="true"]');
    } else if (userStatus == "offline") {
        redirectTag = document.querySelector('[session="false"]');
    }

    if (redirectTag) {
        const redirectLink = redirectTag.getAttribute("href");
        if (redirectLink) {
            if (userStatus == "offline") {
                Config.delete("userId");
                Config.delete("token");
                setSessionCookie(null);
                if (window.CoCreate?.socket) window.CoCreate.socket.userId = null;
            }

            const currentPath = new URL(location.href).pathname.replace(
                "/index.html",
                "/"
            );
            const targetPath = new URL(
                redirectLink,
                location.href
            ).pathname.replace("/index.html", "/");

            if (currentPath !== targetPath) {
                location.href = redirectLink;
            }
        }
    }

    if (userStatus) {
        const sessionElements = document.querySelectorAll(
            '[session]:not([session="true"], [session="false"])'
        );
        for (let i = 0; i < sessionElements.length; i++) {
            sessionElements[i].setAttribute("session", userStatus);
        }
    }
}

export function initSession() {
    if (document.querySelector("[session]")) {
        if (!window.CoCreate?.socket) {
            document.addEventListener("socketLoaded", initSession, { once: true });
            return;
        }
        window.CoCreate.socket.send({
            execute: "checkSession",
            broadcast: false,
            broadcastSender: false,
            broadcastClient: false
        });
    }
}

function checkSession() {
    clearTimeout(checkSessionTimeout);
    checkSessionTimeout = setTimeout(() => {
        if (!window.CoCreate?.socket) {
            document.addEventListener("socketLoaded", checkSession, { once: true });
            return;
        }
        window.CoCreate.socket.send({
            execute: "checkSession",
            broadcast: false,
            broadcastClient: false
        });
    }, 500);
}

function finishAction(action, response = {}) {
    const success = response.success === true && !response.error;
    if (!success) action.abort();

    render({
        selector: '[template~="notification"]',
        data: {
            type: action.name,
            status: success ? "success" : "error",
            message:
                response.message ||
                (success
                    ? successMessages[action.name]
                    : "Unable to complete the request. Please try again."),
            success
        }
    });

    if (success) action.end(response);
}

let listening = false;
function initSocket() {
    if (listening) return;
    if (!window.CoCreate?.socket) {
        document.addEventListener("socketLoaded", initSocket, { once: true });
        return;
    }
    window.CoCreate.socket.listen("updateUserStatus", updateUserStatus);
    listening = true;
}

export function init() {
    if (initialized) return;
    initialized = true;

    initSessionCookie();
    initSocket();
    Actions.init({
        name: "signOut",
        endEvent: "signOut",
        callback: async (action) => {
            try {
                signOut(action);
            } catch (error) {
                finishAction(action, {
                    success: false,
                    message:
                        error.message ||
                        "Unable to complete the request. Please try again."
                });
            }
        }
    });
    initSession();
    Observer.init({
        name: "CoCreateUserSessionAddedNodes",
        types: ["addedNodes"],
        selector: "[session]",
        callback: () => checkSession()
    });
}

export default {
    init,
    setSessionCookie,
    signOut,
    updateUserStatus,
    redirect,
    initSession,
    initSocket
};
