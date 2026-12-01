import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const threadIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const lifetimeMs = 8 * 60 * 60 * 1000;

function forbidden() {
  return Object.assign(new Error("没有这个会话的面板授权，请在所属对话重新打开面板。"), { statusCode: 403 });
}

// A token belongs to one owning conversation and one generation of its anchor thread.
export function createPanelAccess(owners, identities, now = Date.now) {
  const key = randomBytes(32);
  const sign = payload => createHmac("sha256", key).update(payload).digest();
  const ownsRoot = (owner, id) => {
    const identity = identities.get(id);
    return threadIdPattern.test(id) && owners.get(id)?.ownerConversationId === owner &&
      identity?.kind === "managed_root" && identity.sourceVerified !== false;
  };

  function issue(owner, threadId = null) {
    const entry = owners.get(threadId);
    if (!owner || (threadId !== null && (typeof threadId !== "string" || !ownsRoot(owner, threadId)))) throw forbidden();
    const payload = Buffer.from(JSON.stringify([owner, threadId, entry?.ownerGen ?? null, now() + lifetimeMs])).toString("base64url");
    return payload + "." + sign(payload).toString("base64url");
  }

  function scope(token, requestedThread) {
    if (typeof token !== "string" || !/^[\w-]{1,1024}\.[\w-]{43}$/.test(token)) throw forbidden();
    const [payload, signature] = token.split(".");
    if (!timingSafeEqual(sign(payload), Buffer.from(signature, "base64url"))) throw forbidden();
    const [owner, anchor, ownerGen, expiresAt] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const entry = owners.get(anchor);
    if (now() >= expiresAt || (anchor !== null && (!ownsRoot(owner, anchor) || entry.ownerGen !== ownerGen))) throw forbidden();

    const threadId = requestedThread === undefined ? anchor : requestedThread;
    if (requestedThread !== undefined && (typeof threadId !== "string" || !ownsRoot(owner, threadId))) throw forbidden();
    const threadIds = Array.from(owners.keys()).filter(id => ownsRoot(owner, id));
    return { owner, anchor, threadId, threadIds };
  }

  return { issue, scope };
}
