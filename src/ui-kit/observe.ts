import { noChange, type TemplateResult } from "lit";
import { AsyncDirective, directive } from "lit/async-directive.js";
import { ignoreElements, merge, mergeWith, of, type Observable } from "rxjs";

class ObserveDirective extends AsyncDirective {
  private observable: Observable<unknown> | undefined;
  private unsubscribe: (() => void) | undefined;
  private gen = 0;

  render(observable: Observable<unknown>) {
    if (this.observable !== observable) {
      this.cleanup();
      this.observable = observable;
      if (this.isConnected) {
        return this.subscribe(observable);
      }
    }
    return noChange;
  }

  private subscribe(observable: Observable<unknown>): unknown {
    const myGen = ++this.gen;
    let syncValue: unknown = noChange;
    let isSync = true;

    const sub = observable.subscribe((v: unknown) => {
      if (myGen !== this.gen) return;
      if (isSync) {
        syncValue = v;
        return;
      }
      if (this.isConnected) {
        this.setValue(v);
      }
    });

    isSync = false;
    this.unsubscribe = () => sub.unsubscribe();
    return syncValue;
  }

  private cleanup(): void {
    this.gen += 1;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  disconnected(): void {
    this.cleanup();
  }

  reconnected(): void {
    if (this.observable) {
      const val = this.subscribe(this.observable);
      if (val !== noChange && this.isConnected) {
        this.setValue(val);
      }
    }
  }
}

export const observe = directive(ObserveDirective);

export function withEffect(template: TemplateResult, ...effects$: Observable<unknown>[]): TemplateResult {
  const combined$ = effects$.length === 1 ? effects$[0] : merge(...effects$);
  return observe(of(template).pipe(mergeWith(combined$.pipe(ignoreElements())))) as TemplateResult;
}
