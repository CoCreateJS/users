/********************************************************************************
 * Copyright (C) 2023 CoCreate and Contributors.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 ********************************************************************************/

// Commercial Licensing Information:
// For commercial use of this software without the copyleft provisions of the AGPLv3,
// you must obtain a commercial license from CoCreate LLC.
// For details, visit <https://CoCreateJS.com/licenses/> or contact us at sales@CoCreateJS.com.

import { documentSelector, uuid as newUuid } from '@cocreate/utils';

let server;

const isClientId = value => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);

function connectionFields(data) {
    return {
        host: data.host,
        organizationId: data.organizationId,
        clientId: data.clientId,
        socketId: data.socketId
    };
}

async function retireClientSockets(organizationId, clientId, userId, preserveSocketId, clearPreservedSocket = false) {
    const invalidation = {
        execute: 'socket.session.invalidate', organizationId, clientId,
        userId, preserveSocketId, clearPreservedSocket, log: false
    };
    await server?.send?.(invalidation);
}

// Credential operations are private CRUD work. Only the final application response
// carries the requesting client's delivery and correlation fields.
function privateRequest(data) {
    const envelope = { ...data };
    for (const field of [
        "socketId", "clientId", "uuid", "frameId",
        "broadcast", "broadcastClient", "broadcastSender", "subscription", "subscriptionKeys",
        "server", "worker", "cluster", "primary", "serverId", "workerId", "clusterId", "response"
    ]) delete envelope[field];
    return envelope;
}

function redactForLog(value) {
    if (Array.isArray(value)) return value.map(redactForLog);
    if (!value || typeof value !== "object") return value;

    const redacted = {};
    for (const [key, entry] of Object.entries(value)) {
        const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
        redacted[key] = /(password|token|apikey|secret|authorization|cookie|connectionstring|privatekey|recoveryid)/.test(normalizedKey)
            ? "[REDACTED]"
            : redactForLog(entry);
    }
    return redacted;
}

function logSignIn(label, value) {
    console.info(`[@cocreate/users] ${label}`, redactForLog(value));
}

/**
 * Handles the user sign-up process by performing identity validation,
 * contact record synchronization, and credential attachment.
 * @private
 * @environment server
 */
async function signUp(data) {
    try {
        let response = {
            ...connectionFields(data),
            execute: "signUp",
            success: false,
            message: "signUp failed",
            organizationId: data.organizationId,
            uuid: data.uuid
        };

        const userObject = Array.isArray(data.user?.object)
            ? data.user.object[0]
            : data.user?.object;
        const targetEmail = userObject?.email ?? data.userKey?.object?.email;
        const targetId = userObject?.uuid ?? userObject?._id;

        // --- STEP 1: The Ultimate Gatekeeper Check ---
        // We look in the 'keys' array to see if this email OR this ID is already registered.
        if (!server || !server.db) return;

        const keyCheck = await server.db.execute({
            execute: "db.object.read",
            organizationId: data.organizationId,
            host: data.host,
            userId: data.userId,
            array: "keys",
            filter: {
                limit: 1,
                query: {
                    $or: [
                        ...(targetEmail ? [{ email: targetEmail }] : []),
                        ...(targetId ? [{ key: targetId }] : [])
                    ]
                }
            }
        });

        // Detailed error messaging for the user
        if (keyCheck?.object?.length > 0) {
            const match = keyCheck.object[0];

            if (match.email === targetEmail && match.key !== targetId) {
                response.message = "Email is already in use with another account";
            } else if (match.key === targetId) {
                response.message = "You already have an account, try signing in instead";
            } else {
                response.message = "An account with these details already exists";
            }

            server.send(response);
            return; // Exit early: Gatekeeper blocked the sign-up.
        }

        // --- STEP 2: Resolve or Create the Contact ---
        if (data.user) {
            if (userObject) {
                delete userObject.password; // Remove password attribute to avoid plain text database leakage
            }

            const userRequest = privateRequest({
                ...data.user,
                execute: "db.object.create",
                host: data.host,
                userId: data.userId,
                organizationId: data.organizationId
            });
            let userResult = await server.db.execute(userRequest);

            // --- STEP 3: Create the Key ---
            if (data.userKey && userResult.object?.[0]?.uuid) {
                const resolvedUserId = userResult.object[0].uuid;

                const userKeyRequest = privateRequest({
                    ...data.userKey,
                    execute: "db.object.create",
                    host: data.host,
                    userId: data.userId,
                    organizationId: data.organizationId,
                    object: {
                        ...data.userKey.object,
                        type: "user",
                        userId: resolvedUserId,
                        key: resolvedUserId,
                        email: targetEmail
                    }
                });

                // Get the result and check for an ID to confirm success
                let createdKey = await server.db.execute(userKeyRequest);

                if (createdKey.object?.[0]?.uuid) {
                    response.success = true;
                    response.message = "signUp successful";
                } else {
                    response.message = "Account creation failed at credential stage";
                }
            } else {
                response.message = "Account creation failed at user stage";
            }
        }

        server.send(response);

    } catch (error) {
        console.error("signup error", error);
    }
}

/**
 * Executes credential matching queries, assigns socket-level identifiers,
 * and encodes secure session web tokens.
 * @private
 * @environment server
 */
async function signIn(data) {
    try {
        if (!server || !server.db) return;

        data.execute = "db.object.read";
        data.array = "keys";
        const request = privateRequest(data);
        const result = await server.db.execute(request);

        let response = {
            ...connectionFields(data),
            host: result.host || data.host,
            storage: result.storage ?? data.storage,
            database: result.database ?? data.database,
            execute: "signIn",
            success: false,
            message: "signIn failed",
            userStatus: "offline",
            organizationId: data.organizationId,
            uuid: data.uuid
        };

        if (result.success === false || result.error) {
            response.message = "Sign-in database lookup failed";
            console.warn("[@cocreate/users] sign-in lookup failed", {
                reason: "database_lookup_failed",
                errorCode: result.errorCode,
                organizationId: data.organizationId,
                host: result.host || data.host,
                storage: result.storage ?? data.storage,
                database: result.database ?? data.database
            });
            server.send(response);
            return;
        }

        if (!result.object?.[0]) {
            const email = data.filter?.query?.email;
            let reason = "credentials_not_found";

            if (typeof email === "string" && email) {
                const emailRequest = privateRequest({
                    ...data,
                    storage: result.storage ?? data.storage,
                    database: result.database ?? data.database,
                    filter: {
                        ...data.filter,
                        query: { email },
                        limit: 1
                    }
                });
                logSignIn("sign-in email lookup request", emailRequest);
                const emailResult = await server.db.execute(emailRequest);
                logSignIn("sign-in email lookup response", emailResult);

                response.storage = emailResult.storage ?? response.storage;
                response.database = emailResult.database ?? response.database;

                if (emailResult.success === false || emailResult.error) {
                    response.message = "Sign-in database lookup failed";
                    console.warn("[@cocreate/users] sign-in lookup failed", {
                        reason: "database_lookup_failed",
                        errorCode: emailResult.errorCode,
                        organizationId: data.organizationId,
                        host: emailResult.host || result.host || data.host,
                        storage: emailResult.storage ?? result.storage ?? data.storage,
                        database: emailResult.database ?? result.database ?? data.database
                    });
                    server.send(response);
                    return;
                }

                if (emailResult.object?.[0]) {
                    reason = "password_mismatch";
                    response.message = "Password incorrect";
                } else {
                    reason = "email_not_found";
                    response.message = "Email not found";
                }
            } else {
                response.message = "Credentials did not match";
            }

            console.warn("[@cocreate/users] sign-in rejected", {
                reason,
                organizationId: data.organizationId,
                host: result.host || data.host,
                storage: response.storage,
                database: response.database
            });
        }

        if (
            result.object?.[0] &&
            (result.object[0].userId || result.object[0].key) &&
            server.authenticate
        ) {
            const userId = result.object[0].userId ?? result.object[0].key;
            const keyResult = await server.db.execute({
                execute: "db.object.read", host: data.host,
                organizationId: data.organizationId, array: "keys",
                filter: { query: { type: { $in: ["user", "password"] }, $or: [{ userId }, { key: userId }] }, limit: 1 }
            });
            const userKey = Array.isArray(keyResult?.object) ? keyResult.object[0] : keyResult?.object;
            const generated = server.kms.security.generateApiKey({ prefix: "", byteLength: 32, encoding: "base64url" });
            const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
            if ((userKey?.userId === userId || userKey?.key === userId) && ["user", "password"].includes(userKey.type) && isClientId(data.clientId) && generated?.apiKey && generated?.hashedKey) {
                const $set = {
                    userId,
                    [`clients.${data.clientId}.session`]: { token: generated.hashedKey, expires }
                };
                if (userKey.type === "password") $set.type = "user";
                const saved = await server.db.execute({
                    execute: "db.object.update", host: data.host,
                    organizationId: data.organizationId, array: "keys",
                    object: { $update: { $set } },
                    filter: { query: { type: { $in: ["user", "password"] }, $or: [{ userId }, { key: userId }] }, limit: 1 }
                });
                if (saved?.success === false || saved?.error || !saved?.object?.length) {
                    response.message = "Sign-in session persistence failed";
                    server.send(response);
                    return;
                }
                const token = generated.apiKey;
                const socket = server.socket?.get(data.socketId);
                await retireClientSockets(data.organizationId, data.clientId, undefined, data.socketId);
                if (socket) {
                    socket.userId = userId;
                    socket.expires = Date.parse(expires);
                    socket.authenticated = true;
                }
                response.success = true;
                response.message = "signIn successful";
                response.userStatus = "online";
                response.userId = userId;
                response.token = token;
            }
        }

        server.send(response);
        server.send({
            ...connectionFields(data),
            host: result.host || data.host,
            execute: "updateUserStatus",
            userId: response.userId,
            userStatus: response.userStatus,
            organizationId: data.organizationId
        });
    } catch (error) {
        console.error("signIn failed", error);
    }
}

async function signOut(data) {
    if (!server?.db || !server.authenticate?.execute || !isClientId(data?.clientId) || !data?.userId || typeof data.token !== "string") return;
    const socket = server.socket?.get(data.socketId);
    const authPayload = {
        organizationId: data.organizationId, host: data.host,
        userId: data.userId, clientId: data.clientId
    };
    await server.authenticate.execute(authPayload, data.token, socket);
    if (!authPayload.userId) return;
    const userId = authPayload.userId;
    const result = await server.db.execute({
        execute: "db.object.update", host: data.host,
        organizationId: data.organizationId, array: "keys",
        object: { $update: { $unset: { [`clients.${data.clientId}.session`]: true } } },
        filter: { query: { userId, type: "user" }, limit: 1 }
    });
    const success = result?.success !== false && !result?.error;
    if (success) {
        await retireClientSockets(data.organizationId, data.clientId, userId, data.socketId, true);
        if (socket?.userId === userId) {
            socket.userId = null;
            socket.expires = null;
            socket.apiKey = null;
            socket.authenticated = false;
        }
        server.send({
            ...connectionFields(data), execute: "updateUserStatus",
            userId, userStatus: "offline", organizationId: data.organizationId
        });
    }
    server.send({ ...connectionFields(data), execute: "signOut", success });
}

/**
 * Updates dynamic user activity indicators ('online', 'offline', 'idle').
 * @private
 * @environment server
 */
async function userStatus(data) {
    try {
        if (!server || !server.db) return;

        if (data.userId && data.userStatus) {
            let targetArray = "users"; // default fallback
            let keyData = await server.db.execute({
                execute: "db.object.read",
                host: data.host,
                array: "keys",
                filter: {
                    query: { userId: data.userId, type: "user" },
                    limit: 1
                },
                organizationId: data.organizationId
            });

            const identity = keyData?.object?.[0];
            if (identity?.array) targetArray = identity.array;
            const profileId = identity?.key ?? data.userId;

            data.array = targetArray;
            data["object"] = {
                ...documentSelector(profileId),
                userStatus: data.userStatus
            };

            data.execute = "db.object.update";
            const updatedData = await server.db.execute({ ...data });

            server.send({
                ...connectionFields(data),
                execute: "updateUserStatus",
                host: data.host,
                userId: data.userId,
                clientId: data.clientId,
                userStatus: data.userStatus,
                token: data.token,
                organizationId: data.organizationId
            });
        } else {
            server.send({
                ...connectionFields(data),
                execute: "updateUserStatus",
                host: data.host,
                userId: data.userId,
                userStatus: data.userStatus,
                clientId: data.clientId,
                token: data.token,
                organizationId: data.organizationId
            });
        }
    } catch (error) {
        console.error("userStatus error", error);
    }
}

/**
 * Quickly checks for valid runtime credentials assigned to active client connections.
 * @private
 * @environment server
 */
async function checkSession(data) {
    try {
        data.execute = "updateUserStatus";

        if (!data.userId) data.userStatus = "offline";
        else data.userStatus = "online";

        server.send({ ...data });
    } catch (error) {
        console.error("checkSession error", error);
    }
}

/**
 * Creates, formats, and dispatches email invitations to new team collaborators.
 * @private
 * @environment server
 */
async function inviteUser(data) {
    try {
        if (!server || !server.db) return;

        const inviteId = newUuid();
        let uuid = data.uuid;
        delete data.uuid;

        let targetArray = "users"; // default fallback
        let keyData = await server.db.execute({
            execute: "db.object.read",
            host: data.host,
            array: "keys",
            filter: {
                query: { userId: data.userId, type: "user" },
                limit: 1
            },
            organizationId: data.organizationId
        });

        const identity = keyData?.object?.[0];
        if (identity?.array) targetArray = identity.array;
        const profileId = identity?.key ?? data.userId;

        data.execute = "db.object.update";
        data.array = targetArray;
        data.object = {
            ...documentSelector(profileId),
            "$push.invitations": inviteId,
            "$addToSet.members": data.email
        };

        // Bypass crud.sync check to update across local clients simultaneously
        data.updateDB = true;

        const updatedData = await server.db.execute({ ...data });

        let invitee = await server.db.execute({
            execute: "db.object.read",
            host: updatedData.host,
            array: "users",
            filter: {
                query: { email: updatedData.email },
                limit: 1
            },
            organizationId: updatedData.organizationId
        });

        if (invitee.object && invitee.object[0]) {
            invitee = invitee.object[0].uuid;
        } else {
            invitee = "";
        }

        let htmlBody = `
<html>
<head>
  <title>Welcome to Yellow Oracle!</title>
</head>
<body>
  <p>Hello,</p>

  <p>You have been invited to join ${updatedData.name} on Yellow Oracle.</p>

  <p><a href="${updatedData.origin}${updatedData.path}?email=${updatedData.email}&token=${inviteId}&userId=${invitee}&name=${updatedData.name}" style="color: #ffffff; background-color: #FFD700; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Accept Your Invitation</a></p>

  <p>Please note, this invitation link will expire in 48 hours. We encourage you to accept it soon to begin your journey with ${updatedData.name} on Yellow Oracle.</p>

  <p>If the button above doesn't work, you can copy and paste the following URL into your web browser:</p>
  <p><a href="${updatedData.origin}${updatedData.path}?email=${updatedData.email}&token=${inviteId}&userId=${invitee}&name=${updatedData.name}">${updatedData.origin}${updatedData.path}?email=${updatedData.email}&token=${inviteId}&userId=${invitee}&name=${updatedData.name}</a></p>

  <p>If you received this invitation by mistake or have any questions, please don't hesitate to get in touch with our support team at <a href="mailto:support@${updatedData.hostname}">support@${updatedData.hostname}</a>.</p>

  <p>We look forward to welcoming you to ${updatedData.name}'s Yellow Oracle account!</p>

</body>
</html>                                                                                                            
`;

        let email = {
            execute: "postmark.sendEmail",
            host: updatedData.host,
            postmark: {
                From: updatedData.from,
                To: updatedData.email,
                Subject: `${updatedData.name} has invited you to join them on Yellow Oracle`,
                HtmlBody: htmlBody,
                TextBody:
                    "Hello, \n\nWe received a request to join Yellow Oracle. Please copy and paste the invitation link directly to proceed.",
                MessageStream: "outbound"
            },
            organizationId: updatedData.organizationId
        };

        if (server) {
            server.emit("postmark", email);
        }

        let response = {
            ...connectionFields(data),
            host: updatedData.host || data.host,
            execute: "inviteUser",
            success: true,
            message: "Successfully sent invite",
            organizationId: data.organizationId,
            uuid
        };

        server.send(response);
    } catch (error) {
        data.error = error;
        server.send({ ...data });
        console.error("Invite User failed", error);
    }
}

/**
 * Validates outstanding team tokens and connects user accounts to parent environments.
 * @private
 * @environment server
 */
async function acceptInvite(data) {
    try {
        if (!server || !server.db) return;
        if (!data.token || !data.userId) {
            return;
        }

        const identityResult = await server.db.execute({
            execute: "db.object.read", host: data.host,
            organizationId: data.organizationId, array: "keys",
            filter: { query: { userId: data.userId, type: "user" }, limit: 1 }
        });
        const profileId = identityResult?.object?.[0]?.key ?? data.userId;

        let uuid = data.uuid;
        delete data.uuid;

        data.execute = "db.object.update";
        data.array = "users";
        data.object = {
            "$pull.invitations": data.token,
            "$pull.members": data.email
        };
        data.filter = {
            query: {
                invitations: { $in: [data.token] },
                members: { $in: [data.email] }
            },
            limit: 2
        };

        data.updateDB = true;

        const updatedData = await server.db.execute({ ...data });

        let response = {
            ...connectionFields(data),
            host: updatedData.host || data.host,
            execute: "acceptInvite",
            success: false,
            message:
                "The token is invalid or has expired. However, you can still access your account. Please request a new invite to proceed, and feel free to explore the available features while you wait.",
            organizationId: data.organizationId,
            uuid
        };

        for (let object of updatedData.object) {
            if (object.uuid) {
                delete updatedData.filter;
                updatedData.object = {
                    uuid: object.uuid,
                    "$addToSet.members": profileId
                };
                const finalData = await server.db.execute({ ...updatedData });
                await server.db.execute({
                    execute: "db.object.update",
                    host: finalData.host,
                    array: "users",
                    object: {
                        ...documentSelector(profileId),
                        memberAccount: object.uuid,
                        subscription: "6571fe530c48ef6970900a82"
                    }
                });
                response.success = true;
                response.message = "Invite Accepted";
                break;
            }
        }

        server.send(response);
    } catch (error) {
        console.error("Accept invite failed", error);
    }
}

/**
 * Constructs recovery parameters and sends secure password-reset tokens to verified accounts.
 * @private
 * @environment server
 */
async function forgotPassword(data) {
    try {
        if (!server || !server.db) return;

        const recoveryId = newUuid();
        data.execute = "db.object.update";
        data.array = "keys";
        data.object = { recoveryId };
        data.filter = {
            query: { email: data.email },
            limit: 1
        };

        const result = await server.db.execute(privateRequest(data));

        let response = {
            ...connectionFields(data),
            host: result.host || data.host,
            execute: "forgotPassword",
            success: false,
            message: "Email does not exist",
            organizationId: result.organizationId,
            uuid: data.uuid
        };

        for (let object of result.object) {
            if (object.uuid) {
                response.success = true;
                response.message = "Email Sent";
                let htmlBody = `
<html>
<head>
  <title>Reset Your Password</title>
</head>
<body>
  <p>Hello,</p>

  <p>We received a request to reset the password for your account. If you did not make this request, please ignore this email. Otherwise, you can reset your password using the link below.</p>

  <p><a href="${result.origin}${result.path}?email=${result.email}&token=${recoveryId}&recoveyId=${recoveryId}" style="color: #ffffff; background-color: #007bff; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Reset My Password</a></p>

  <p>This link will expire in 24 hours for your security.</p>

  <p>If you're having trouble with the button above, copy and paste the URL below into your web browser:</p>
  <p><a href="${result.origin}${result.path}?email=${result.email}&token=${recoveryId}&recoveyId=${recoveryId}">${result.origin}${result.path}?email=${result.email}&token=${recoveryId}&recoveyId=${recoveryId}</a></p>

  <p>Need more help? Our support team is here for you. Contact us at <a href="mailto:support@${result.hostname}">support@${result.hostname}</a>.</p>

  <p>Thank you for using our services!</p>

</body>
</html>
`;
                let email = {
                    execute: "postmark.sendEmail",
                    host: result.host,
                    postmark: {
                        From: result.from,
                        To: result.email,
                        Subject: "Reset Your Password Easily",
                        HtmlBody: htmlBody,
                        TextBody:
                            "Hello, \n\nWe received a request to reset the password for your account. If you did not make this request, please ignore this email. Otherwise, you can reset your password by accessing your personal recovery link directly.",
                        MessageStream: "outbound"
                    },
                    organizationId: result.organizationId
                };

                if (server) {
                    server.emit("postmark", email);
                }
                break;
            }
        }

        server.send(response);
    } catch (error) {
        console.error("Forgot Password failed", error);
    }
}

/**
 * Validates individual recovery tokens and writes new user credentials safely.
 * @private
 * @environment server
 */
async function resetPassword(data) {
    try {
        if (!server || !server.db) return;
        if (!data.email || !data.password || !data.token) return;

        data.execute = "db.object.update";
        data.array = "keys";
        data.object = { password: data.password, recoveryId: "" };
        data.filter = {
            query: { email: data.email, recoveryId: data.token },
            limit: 1
        };

        const result = await server.db.execute(privateRequest(data));

        let response = {
            ...connectionFields(data),
            host: result.host || data.host,
            execute: "resetPassword",
            success: false,
            message: "Token is invalid or has expired",
            organizationId: result.organizationId,
            uuid: data.uuid
        };

        for (let object of result.object) {
            if (object.uuid) {
                response.success = true;
                response.message = "Password reset successful";
                break;
            }
        }

        server.send(response);
    } catch (error) {
        console.error("Password reset failed", error);
    }
}

/**
 * Registers user socket handlers on a CoCreate server context.
 * @param {Object} serverInstance - Server providing CRUD and socket services.
 * @returns {Object} The configured server context.
 * @public
 * @environment server
 */
export function init(serverInstance) {
    if (!serverInstance?.db?.execute) {
        throw new Error("[@cocreate/users] init requires a server with db.execute().");
    }

    server = serverInstance;
    const operations = {
        signUp,
        signIn,
        signOut,
        userStatus,
        checkSession,
        inviteUser,
        acceptInvite,
        forgotPassword,
        resetPassword
    };
    server.users = {
        async execute(data) {
            const [, operation] = String(data?.execute || "").split(".");
            const handler = operations[operation];
            if (!handler) throw new Error("Unknown users operation: " + data?.execute);
            return handler(data);
        }
    };
    // Keep existing top-level names routable while callers migrate to users.<operation>.
    for (const [name, handler] of Object.entries(operations)) {
        server[name] = { execute: payload => handler(payload) };
    }
    return server;
}

/**
 * A simple users component in vanilla javascript. Easily configured using HTML5 attributes and/or JavaScript API.
 *
 * @module users
 * @environment server
 */
