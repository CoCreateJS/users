import Config from "@cocreate/config";

export function setSessionCookie(token) {
    const secure = window.location.protocol === "https:" ? "; Secure" : "";
    const attributes = `Path=/; SameSite=Lax${secure}`;
    const session = token ? {
        token,
        userId: Config.get("userId"),
        clientId: Config.get("clientId")
    } : {};

    for (const [name, value] of Object.entries({
        token: session.token,
        userId: session.userId,
        clientId: session.clientId
    })) {
        const cookieValue = value ? encodeURIComponent(value) : "";
        const expires = value ? "" : "; Max-Age=0";
        document.cookie = `${name}=${cookieValue}; ${attributes}${expires}`;
    }
}

export function initSessionCookie() {
    const token = Config.get("token");
    if (token) setSessionCookie(token);
}
