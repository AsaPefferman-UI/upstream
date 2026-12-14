export const BaseElement = typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as typeof HTMLElement);

export function lazySheet(cssText: string): () => CSSStyleSheet {
  let sheet: CSSStyleSheet | null = null;
  return () => {
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(cssText);
    }
    return sheet;
  };
}

type ShadowHook = (shadow: ShadowRoot) => (() => void) | void;

const shadowHooks = new Set<ShadowHook>();
const activeShadows = new Map<ShadowRoot, Map<ShadowHook, (() => void) | void>>();

export function onShadowRootConnect(hook: ShadowHook): () => void {
  shadowHooks.add(hook);
  for (const [shadow, cleanups] of activeShadows) {
    cleanups.set(hook, hook(shadow));
  }
  return () => {
    shadowHooks.delete(hook);
    for (const cleanups of activeShadows.values()) {
      cleanups.get(hook)?.();
      cleanups.delete(hook);
    }
  };
}

export function connectManagedShadow(shadow: ShadowRoot): void {
  if (activeShadows.has(shadow)) return;
  const cleanups = new Map<ShadowHook, (() => void) | void>();
  activeShadows.set(shadow, cleanups);
  for (const hook of shadowHooks) {
    cleanups.set(hook, hook(shadow));
  }
}

export function disconnectManagedShadow(shadow: ShadowRoot): void {
  const cleanups = activeShadows.get(shadow);
  if (!cleanups) return;
  activeShadows.delete(shadow);
  for (const cleanup of cleanups.values()) cleanup?.();
}

export function activeManagedShadowCount(): number {
  return activeShadows.size;
}
