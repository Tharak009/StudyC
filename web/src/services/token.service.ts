const TOKEN_KEY = "studyconnect_access_token";
let accessToken: string | null = null;
let failureListener: (() => void) | null = null;
const tokenListeners = new Set<(token: string | null) => void>();

export const tokenService = {
  get: (): string | null => {
    if (accessToken) return accessToken;
    if (typeof window !== "undefined" && window.localStorage) {
      accessToken = localStorage.getItem(TOKEN_KEY);
    }
    return accessToken;
  },
  set: (token: string | null) => {
    const changed = accessToken !== token;
    accessToken = token;
    if (typeof window !== "undefined" && window.localStorage) {
      if (token) {
        localStorage.setItem(TOKEN_KEY, token);
      } else {
        localStorage.removeItem(TOKEN_KEY);
      }
    }
    if (changed) tokenListeners.forEach((listener) => listener(token));
  },
  subscribe: (listener: (token: string | null) => void) => {
    tokenListeners.add(listener);
    return () => { tokenListeners.delete(listener); };
  },
  onFailure: (listener: () => void) => {
    failureListener = listener;
    return () => {
      if (failureListener === listener) failureListener = null;
    };
  },
  notifyFailure: () => failureListener?.()
};

