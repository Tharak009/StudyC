import { createContext } from "react";

// Scoped to the mounted eligible account. Only unsent text survives ordinary navigation.
export const ChatDrafts = createContext<Map<string, Record<string, string>> | null>(null);
