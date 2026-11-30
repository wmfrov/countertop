// Bridge to the Countertop desktop shell (Pake/Tauri). Every function is a
// no-op in a normal browser, where `window.__TAURI__` does not exist.

export type DisplayMode = "window" | "menubar";

export type MenuBarAction = {
  id: string;
  action: "increment" | "decrement" | "reset" | "open-settings";
};

type TauriGlobal = {
  core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
  event?: {
    listen?: <T>(
      event: string,
      handler: (event: { payload: T }) => void,
    ) => Promise<() => void>;
  };
};

function tauri(): TauriGlobal | null {
  return (window as { __TAURI__?: TauriGlobal }).__TAURI__ ?? null;
}

/** True only inside the packaged app with Countertop's menu bar support. */
export function hasMenuBarSupport(): boolean {
  const t = tauri();
  return Boolean(t?.core?.invoke && t?.event?.listen);
}

function invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  const fn = tauri()?.core?.invoke;
  return fn ? fn(cmd, args) : Promise.resolve(undefined);
}

export async function getDisplayMode(): Promise<DisplayMode> {
  const mode = await invoke("countertop_get_mode");
  return mode === "menubar" ? "menubar" : "window";
}

export function setDisplayMode(mode: DisplayMode): Promise<unknown> {
  return invoke("countertop_set_mode", { mode });
}

export function syncMenuBar(
  counters: { id: string; label: string; count: number }[],
): Promise<unknown> {
  return invoke("countertop_sync", { counters });
}

export function settingsClosed(): Promise<unknown> {
  return invoke("countertop_settings_closed");
}

/** Subscribe to a shell event; returns an unsubscribe function. */
export function listenDesktop<T>(event: string, handler: (payload: T) => void): () => void {
  const listen = tauri()?.event?.listen;
  if (!listen) return () => {};
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  listen<T>(event, (e) => handler(e.payload))
    .then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    })
    .catch((error) => console.error(`Could not listen for ${event}`, error));
  return () => {
    cancelled = true;
    unlisten?.();
  };
}
