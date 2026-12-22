import { actions as Actions } from "@cocreate/elements";
import { renderNotification } from "./renderNotification.js";

const successMessages = {
    signUp: "Successfully signed up"
};

export async function signUp(action) {
    if (!action.form) throw new Error("A form is required");

    const object = await action.form.getData("");
    if (!object || !Object.keys(object).length) throw new Error("No user data was found in the signup form");
    const user = { array: action.form.getAttribute("array"), object };

    const userObject = Array.isArray(user.object)
        ? (user.object[0] ||= {})
        : (user.object ||= {});
    const credentials = {};
    const credentialInputs = action.form.querySelectorAll(
        'input[key="email"], input[key="password"]'
    );
    for (const input of credentialInputs) {
        const key = input.getAttribute("key");
        if (key === "password" && input.type === "text") {
            input.type = "password";
        }
        credentials[key] = await input.getValue();
    }
    Object.assign(userObject, credentials);

    if (!credentials.email || !credentials.password) {
        throw new Error("Email and password are required for signup");
    }

    const userKey = {
        execute: "db.object.create",
        array: "keys",
        object: {
            type: "user",
            key: userObject.uuid,
            roles: userObject.roles || [userObject["roles[]"]],
            email: credentials.email,
            password: credentials.password,
            array: user.array
        }
    };

    const socket = await window.CoCreate.socket.getSockets();
    if (
        !socket[0] ||
        !socket[0].connected ||
        !window.navigator.onLine ||
        window.CoCreate.socket.serverOrganization == false
    ) {
        user.execute = "db.object.create";
        const createdUser = await window.CoCreate.db.execute(user);
        const userId = createdUser?.object?.[0]?.uuid ?? createdUser?.object?.uuid ?? userObject.uuid;
        if (userId !== undefined) {
            userKey.object.userId = userId;
            userKey.object.key = userId;
        }
        const response = await window.CoCreate.db.execute(userKey);
        finishAction(
            action,
            {
                ...response,
                success: !response?.error && Boolean(response?.object?.[0]?.uuid)
            }
        );
    } else {
        const request = {
            execute: "signUp",
            user,
            userKey,
            broadcastClient: false
        };
        const response = await window.CoCreate.socket.send(request);
        finishAction(action, response);
    }
}

function finishAction(action, response = {}) {
    const success = response.success === true && !response.error;
    if (!success) action.abort();

    renderNotification({
        type: action.name,
        status: success ? "success" : "error",
        message:
            response.message ||
            (success
                ? successMessages[action.name]
                : "Unable to complete the request. Please try again."),
        success
    });

    if (success) action.end(response);
}

export function init() {
    Actions.init({
        name: "signUp",
        endEvent: "signUp",
        callback: async (action) => {
            try {
                if (!action.form) throw new Error("A form is required");
                await signUp(action);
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
}

export default { init, signUp };
