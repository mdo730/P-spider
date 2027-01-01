import { useEffect, useState, useSyncExternalStore } from 'react';

const callbacks = new Map<Element, (near: boolean) => void>();
let observer: IntersectionObserver | undefined;
const visibilityListeners = new Set<() => void>();

function notifyVisibility() {
  for (const listener of visibilityListeners) listener();
}

function subscribeVisibility(listener: () => void) {
  if (!visibilityListeners.size)
    document.addEventListener('visibilitychange', notifyVisibility);
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
    if (!visibilityListeners.size)
      document.removeEventListener('visibilitychange', notifyVisibility);
  };
}

function isDocumentVisible() {
  return !document.hidden;
}

export function useNearViewport<T extends HTMLElement>() {
  const [element, ref] = useState<T | null>(null);
  const [near, setNear] = useState(false);
  const visible = useSyncExternalStore(subscribeVisibility, isDocumentVisible);

  useEffect(() => {
    if (!element) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        callbacks.get(entry.target)?.(entry.isIntersecting);
      }
    }, { rootMargin: '200px' });
    callbacks.set(element, setNear);
    observer.observe(element);
    return () => {
      callbacks.delete(element);
      observer?.unobserve(element);
    };
  }, [element]);

  return [ref, !!element && near && visible] as const;
}
