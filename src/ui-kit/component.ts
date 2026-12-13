import { html, type TemplateResult } from "lit";
import { Directive, directive } from "lit/directive.js";

class ComponentDirective extends Directive {
  private prevFactory: unknown;
  private prevDeps: unknown[] | undefined;
  private latestProps: Record<string, unknown> = {};
  private propsProxy: Record<string, unknown> | undefined;
  private cached: TemplateResult | undefined;

  render<TProps extends object | undefined>(factory: (params: TProps) => TemplateResult, params: TProps): TemplateResult {
    const deps: unknown[] = [];

    for (const k of Object.keys(this.latestProps)) delete this.latestProps[k];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        this.latestProps[k] = v;
        if (typeof v !== "function") deps.push(k, v);
      }
    }

    const factoryChanged = this.prevFactory !== factory;
    const changed = factoryChanged || !this.prevDeps || this.prevDeps.length !== deps.length || deps.some((d, i) => !Object.is(d, this.prevDeps![i]));
    if (changed) {
      this.prevFactory = factory;
      this.prevDeps = deps;
      if (params && (!this.propsProxy || factoryChanged)) {
        this.propsProxy = new Proxy(this.latestProps, {
          get: (target, prop) => {
            const val = Reflect.get(target, prop);
            if (typeof val === "function") {
              return (...args: unknown[]) => {
                const fn = Reflect.get(target, prop);
                return typeof fn === "function" ? fn.apply(target, args) : undefined;
              };
            }
            return val;
          },
        });
      }
      this.cached = factory((params ? this.propsProxy : undefined) as TProps);
    }

    return this.cached!;
  }
}

const renderComponent = directive(ComponentDirective);

export function component<TProps extends object | undefined = undefined>(factory: (params: TProps) => TemplateResult) {
  return (params?: TProps) => html`${renderComponent(factory as (p: object | undefined) => TemplateResult, params)}`;
}
