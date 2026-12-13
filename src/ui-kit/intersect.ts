import { noChange, type ElementPart } from "lit";
import { AsyncDirective, directive } from "lit/async-directive.js";

class IntersectDirective extends AsyncDirective {
  private observer: IntersectionObserver | null = null;
  private element: Element | null = null;
  private callback: (() => void) | null = null;
  private options: IntersectionObserverInit | undefined;

  render(_callback: () => void, _options?: IntersectionObserverInit) {
    return noChange;
  }

  override update(part: ElementPart, [callback, options]: [() => void, IntersectionObserverInit?]) {
    this.callback = callback;
    this.options = options;
    const el = part.element;
    if (this.element !== el) {
      this.cleanup();
      this.element = el;
      if (this.isConnected && typeof IntersectionObserver !== "undefined") {
        this.attach(el, options);
      }
    }
    return noChange;
  }

  private attach(el: Element, options?: IntersectionObserverInit): void {
    this.observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) this.callback?.();
    }, options);
    this.observer.observe(el);
  }

  private cleanup(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  disconnected(): void {
    this.cleanup();
  }

  reconnected(): void {
    if (this.element && !this.observer && typeof IntersectionObserver !== "undefined") {
      this.attach(this.element, this.options);
    }
  }
}

export const onIntersect = directive(IntersectDirective);
