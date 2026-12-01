export const LINUXDO_AUTHORIZE = "https://connect.linux.do/oauth2/authorize";
export const LINUXDO_TOKEN = "https://connect.linux.do/oauth2/token";
export const LINUXDO_USER = "https://connect.linux.do/api/user";
export const LINUXDO_SUB = "linuxdo:";

export function linuxdoId(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value)) return value;
  return null;
}

export function linuxdoAllowlist(env) {
  return new Set((env.ALLOWED_LINUXDO_IDS || "").split(",").map(value => value.trim())
    .filter(value => linuxdoId(value) !== null));
}

export function linuxdoEnabled(env) {
  return Boolean(env.LINUXDO_CLIENT_ID && env.LINUXDO_CLIENT_SECRET) && linuxdoAllowlist(env).size > 0;
}

export function isLinuxdoSub(sub) {
  return typeof sub === "string" && sub.startsWith(LINUXDO_SUB);
}

export function linuxdoAllowed(env, sub) {
  return isLinuxdoSub(sub) && linuxdoAllowlist(env).has(sub.slice(LINUXDO_SUB.length));
}

export function linuxdoIdentity(user) {
  if (!user || typeof user !== "object" || Array.isArray(user)) return null;
  const prototype = Object.getPrototypeOf(user);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const id = linuxdoId(user.id);
  const username = typeof user.username === "string" ? user.username.trim() : "";
  if (id === null || !username) return null;
  const display = typeof user.name === "string" && user.name.trim() ? user.name.trim() : username;
  return {
    id,
    username: username.slice(0, 64),
    name: display.slice(0, 64),
    usable: user.active === true && user.silenced === false,
  };
}
