/**
 * API origin prefix. Empty on the web (same-origin API); the native iOS
 * build sets VITE_API_BASE to the deployed backend origin.
 */
export const API_BASE: string = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, "") ?? "";
